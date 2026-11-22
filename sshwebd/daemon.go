package main

// 守护进程：保管终端会话 (Windows 用 ConPTY)，SSH 断开、客户端都走了会话也继续跑；
// 没有会话、也没有客户端连着超过 idle 就自己退出 (不常驻占资源)。
// 会话同时存到硬盘，电脑重启后有人接时在原来的目录重新打开 (1.0.0 起，见 persist.go)

import (
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/url"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxSessions   = 32
	replayChunk   = 32 << 10
	clientQueue   = 4096     // 一个客户端最多积压这么多帧、
	clientBytes   = 32 << 20 // 这么多字节还没发出去，再多说明它卡住了：断开它 (重新接上会补发)
	writeDeadline = 30 * time.Second
)

type daemon struct {
	mu       sync.Mutex
	sessions map[string]*session
	conns    int
	lastBusy time.Time
	idle     time.Duration
	bufSize  int
	detached bool
	ln       net.Listener
	quit     chan struct{}
	quitOnce sync.Once
	// 存到硬盘的 (见 persist.go)：启动时读到的、还没恢复的会话；自己结束了、过一会儿再删的；
	// 关机 / 升级时会话结束了也不删
	saved      map[string]*savedMeta
	pendingDel map[string]*time.Timer
	noDelete   bool
}

type session struct {
	d          *daemon
	id         string
	shell      string
	cwd        string
	created    time.Time
	p          ptyProc
	mu         sync.Mutex // 管 ring / clients / title / cwd / 大小 / 时间
	ring       *ring
	clients    map[*client]struct{}
	title      string
	cols, rows int
	lastOut    time.Time
	lastIn     time.Time
	inMu       sync.Mutex
	exited     bool
	// 存到硬盘 (见 persist.go)：新建时要的 shell 和环境变量 (恢复时照着再开)、有没写的输出 (在 mu 下改)、
	// 是不是被 kill 的 (马上删存的)；从硬盘恢复的：恢复的时间 (也当 epoch 回给客户端) 和那段说明从输出的第几个字节开始
	reqShell    string
	reqEnv      map[string]string
	st          *sessStore
	unsaved     bool
	killed      bool
	restoredAt  int64
	restoredPos int64
}

type client struct {
	tag     string // 客户端的标记 (见 Request.Tag)
	sizes   bool   // 要终端大小的变化 (见 Request.Sizes)
	conn    net.Conn
	out     chan []byte
	pending atomic.Int64 // 排着队还没发出去的字节
	closed  bool         // 在 session.mu 下改
}

func newDaemon(ln net.Listener, idle time.Duration, bufSize int) *daemon {
	return &daemon{sessions: map[string]*session{}, lastBusy: time.Now(), idle: idle, bufSize: bufSize, ln: ln, quit: make(chan struct{}), detached: !inJob(),
		saved: map[string]*savedMeta{}, pendingDel: map[string]*time.Timer{}}
}

func (d *daemon) serve() {
	go d.idleLoop()
	go d.saveLoop()
	for {
		c, err := d.ln.Accept()
		if err != nil {
			select {
			case <-d.quit:
				return
			default:
			}
			log.Printf("accept: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go d.handle(c)
	}
}

func (d *daemon) stop() {
	d.quitOnce.Do(func() {
		close(d.quit)
		d.ln.Close()
	})
}

func (d *daemon) idleLoop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-d.quit:
			return
		case <-t.C:
		}
		d.mu.Lock()
		idle := len(d.sessions) == 0 && d.conns == 0 && time.Since(d.lastBusy) > d.idle
		d.mu.Unlock()
		if idle {
			log.Printf("没有会话了，退出")
			d.dropPending()
			d.stop()
			return
		}
	}
}

func (d *daemon) hello(typ string) Msg {
	return Msg{Type: typ, Version: version, PID: os.Getpid(), Detached: d.detached}
}

func (d *daemon) handle(c net.Conn) {
	d.mu.Lock()
	d.conns++
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.conns--
		d.lastBusy = time.Now()
		d.mu.Unlock()
	}()
	for {
		t, p, err := readFrame(c)
		if err != nil || t != fHello {
			c.Close()
			return
		}
		var req Request
		if json.Unmarshal(p, &req) != nil {
			writeJSON(c, fMsg, Msg{Type: "error", Error: "请求格式不对"})
			c.Close()
			return
		}
		switch req.Op {
		case "ping":
			writeJSON(c, fMsg, d.hello("hello"))
		case "list":
			m := d.hello("list")
			m.Sessions = d.list()
			d.mu.Lock()
			m.Saved = d.savedList()
			d.mu.Unlock()
			writeJSON(c, fMsg, m)
		case "kill":
			if err := d.kill(req.ID, req.Tag); err != nil {
				writeJSON(c, fMsg, Msg{Type: "error", Error: err.Error()})
			} else {
				writeJSON(c, fMsg, Msg{Type: "ok", ID: req.ID})
			}
		case "quit":
			d.mu.Lock()
			n := len(d.sessions)
			d.mu.Unlock()
			if n > 0 && !req.Force {
				writeJSON(c, fMsg, Msg{Type: "error", Error: "还有 " + strconv.Itoa(n) + " 个会话"})
				continue
			}
			writeJSON(c, fMsg, Msg{Type: "ok"})
			c.Close()
			d.quitAll(req.Force, req.Keep)
			return
		case "attach":
			d.attach(c, req)
			return
		default:
			writeJSON(c, fMsg, Msg{Type: "error", Error: "不认识的请求：" + req.Op})
		}
	}
}

func (d *daemon) list() []SessionInfo {
	d.mu.Lock()
	ss := make([]*session, 0, len(d.sessions))
	for _, s := range d.sessions {
		ss = append(ss, s)
	}
	d.mu.Unlock()
	out := make([]SessionInfo, 0, len(ss))
	for _, s := range ss {
		out = append(out, s.info())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Created < out[j].Created })
	return out
}

func (s *session) info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	ms := func(t time.Time) int64 {
		if t.IsZero() {
			return 0
		}
		return t.UnixMilli()
	}
	var tags []string
	for cl := range s.clients {
		if cl.tag != "" {
			tags = append(tags, cl.tag)
		}
	}
	return SessionInfo{ID: s.id, Shell: s.shell, Cwd: s.cwd, Title: s.title, PID: s.p.Pid(), Created: ms(s.created),
		LastOutput: ms(s.lastOut), LastInput: ms(s.lastIn), Clients: len(s.clients), Tags: tags, Cols: s.cols, Rows: s.rows}
}

// 结束会话。tag 不空：是这个标记的客户端要结束 (比如关掉标签时)，别的标记的客户端还接着就不结束 (别的标签正用着)
func (d *daemon) kill(id, tag string) error {
	d.mu.Lock()
	s := d.sessions[id]
	if m := d.saved[id]; s == nil && m != nil { // 硬盘上存着、还没恢复的：删掉存的
		delete(d.saved, id)
		d.mu.Unlock()
		d.newStore(m.Created).remove()
		log.Printf("删除存着的会话 %s", id)
		return nil
	}
	d.mu.Unlock()
	if s == nil {
		return errors.New("没有这个会话：" + id)
	}
	if tag != "" {
		s.mu.Lock()
		busy := false
		for cl := range s.clients {
			busy = busy || cl.tag != tag
		}
		s.mu.Unlock()
		if busy {
			return errors.New(errInUse)
		}
	}
	log.Printf("结束会话 %s", id)
	s.mu.Lock()
	s.killed = true // 存的马上删 (不等，见 persist.go)
	s.mu.Unlock()
	return s.p.Kill()
}

// quit：结束守护进程。force：会话全部结束；keep (SSH-WEB 换新版时)：会话存好、不删，新版接上时恢复。
// 不带 keep 的 -f 存的全删；不带 -f (没有会话时才走到这里) 存着还没恢复的留着
func (d *daemon) quitAll(force, keep bool) {
	ss := d.live()
	if keep {
		for _, s := range ss {
			s.flush()
		}
		d.mu.Lock()
		d.noDelete = true
		d.mu.Unlock()
	} else if force {
		d.mu.Lock()
		saved := d.saved
		d.saved = map[string]*savedMeta{}
		d.mu.Unlock()
		for _, s := range ss {
			if s.st != nil {
				s.st.remove()
			}
		}
		for _, m := range saved {
			d.newStore(m.Created).remove()
		}
	}
	if !keep {
		d.dropPending()
	}
	for _, s := range ss {
		s.p.Kill()
	}
	d.stop()
}

// 找到要接上的会话，没有就新建；硬盘上存着的 (电脑重启前的) 就恢复它。返回 会话、是不是新建的、是不是恢复的
func (d *daemon) getOrCreate(req Request) (*session, bool, bool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if req.ID != "" {
		if s := d.sessions[req.ID]; s != nil {
			return s, false, false, nil
		}
		if m := d.saved[req.ID]; m != nil {
			if len(d.sessions) >= maxSessions {
				return nil, false, false, errors.New("会话太多了 (最多 " + strconv.Itoa(maxSessions) + " 个)")
			}
			s, err := d.restore(m, req)
			if err != nil {
				return nil, false, false, errors.New("恢复会话失败：" + err.Error())
			}
			return s, true, true, nil
		}
		if req.NoCreate {
			return nil, false, false, errors.New("会话不存在了：" + req.ID)
		}
		if len(req.ID) > 64 {
			return nil, false, false, errors.New("会话 id 太长")
		}
	}
	if len(d.sessions) >= maxSessions {
		return nil, false, false, errors.New("会话太多了 (最多 " + strconv.Itoa(maxSessions) + " 个)")
	}
	id := req.ID
	for n := 1; id == ""; n++ { // 存着还没恢复的会话号也不用 (它们恢复时还是这个号)
		if k := strconv.Itoa(n); d.sessions[k] == nil && d.saved[k] == nil {
			id = k
		}
	}
	cols, rows := req.Cols, req.Rows
	if cols <= 0 || rows <= 0 {
		cols, rows = 120, 30
	}
	cwd := req.Cwd
	if cwd == "" {
		cwd = homeDir()
	}
	env, reqEnv := map[string]string{}, map[string]string{}
	for k, v := range req.Env {
		env[k] = v
		reqEnv[k] = v
	}
	env["SSHWEBD_SESSION"] = id
	// 会话号会重复用 (守护进程重启后又从 1 开始)：再带上创建时间，SSH-WEB 在 /proc 里认这个会话的进程时两个都对上才算
	// (免得认到以前同号会话留下的后台进程)
	// 创建时间也是存到硬盘的文件名 (见 persist.go)：同一毫秒开了两个的往后挪一毫秒
	now := time.Now()
	for d.createdUsed(now.UnixMilli()) {
		now = now.Add(time.Millisecond)
	}
	env["SSHWEBD_STARTED"] = strconv.FormatInt(now.UnixMilli(), 10)
	p, shell, err := startPty(req.Shell, cwd, env, cols, rows)
	if err != nil {
		return nil, false, false, errors.New("启动终端失败：" + err.Error())
	}
	s := &session{d: d, id: id, shell: shell, cwd: cwd, created: now, p: p, ring: newRing(d.bufSize),
		clients: map[*client]struct{}{}, cols: cols, rows: rows, reqShell: req.Shell, reqEnv: reqEnv,
		st: d.newStore(now.UnixMilli()), unsaved: true}
	s.ring.mark(cols, rows) // 一开始的大小 (补发从头开始时按它重放)
	d.sessions[id] = s
	log.Printf("新建会话 %s：%s (pid %d，%dx%d)", id, shell, p.Pid(), cols, rows)
	go s.run()
	return s, true, false, nil
}

func (d *daemon) attach(c net.Conn, req Request) {
	// 主机正在关机：存着的不恢复、也不新开，告诉 SSH-WEB 等开机后再来接 (见 stopping.go)；还开着的会话照常接
	d.mu.Lock()
	live := req.ID != "" && d.sessions[req.ID] != nil
	d.mu.Unlock()
	if !live && systemStopping() {
		log.Printf("主机正在关机，不恢复 / 新开会话 %s", req.ID)
		writeJSON(c, fMsg, Msg{Type: "error", Error: "主机正在关机，开机后再接", Stopping: true})
		c.Close()
		return
	}
	s, created, restored, err := d.getOrCreate(req)
	if err != nil {
		writeJSON(c, fMsg, Msg{Type: "error", Error: err.Error()})
		c.Close()
		return
	}
	cl := &client{tag: req.Tag, sizes: req.Sizes, conn: c, out: make(chan []byte, clientQueue)}
	go cl.writeLoop()
	s.mu.Lock()
	if s.exited {
		s.mu.Unlock()
		cl.out <- jsonFrame(fMsg, Msg{Type: "error", Error: "会话已经结束了"})
		close(cl.out)
		return
	}
	// 同一个标记的旧连接 (这个标签断网前的那条，主机上还没发现断了)：踢掉
	if req.Tag != "" {
		for old := range s.clients {
			if old.tag == req.Tag {
				s.dropClient(old)
			}
		}
	}
	// 补发和登记在同一把锁里：之后的输出一个字节不漏、不重复
	since := req.Since
	// 恢复过的会话：客户端上次收到的位置是恢复以前的 (带的 epoch 不是这次恢复的)，那时的最后一点输出可能没来得及存，
	// 它的位置比存下来的还靠后 —— 从恢复时补的那段说明接着发，不然说明和新 shell 开头的输出它都收不到
	if s.restoredAt != 0 && since != nil && req.Epoch != nil && *req.Epoch != s.restoredAt && *since > s.restoredPos {
		p := s.restoredPos
		since = &p
	}
	start, data := s.ring.since(since)
	m := d.hello("attached")
	m.ID, m.Created, m.At, m.Start, m.End = s.id, created, s.created.UnixMilli(), start, s.ring.total
	m.Restored, m.Epoch = restored, s.restoredAt
	cl.out <- jsonFrame(fMsg, m)
	// 要大小的客户端：在每次大小变化的位置插一个 Z，补完发 replayed (它据此把自己的终端改回自己的大小)
	var marks []sizeMark
	if cl.sizes {
		marks = s.ring.marksFrom(start)
	}
	for _, f := range replayFrames(start, data, marks, replayChunk) {
		cl.out <- f
	}
	if cl.sizes {
		cl.out <- jsonFrame(fMsg, Msg{Type: "replayed", ID: s.id})
	}
	s.clients[cl] = struct{}{}
	resize := req.Cols > 0 && req.Rows > 0 && (req.Cols != s.cols || req.Rows != s.rows)
	s.mu.Unlock()
	if resize {
		s.resize(req.Cols, req.Rows, cl)
	}
	for {
		t, p, err := readFrame(c)
		if err != nil {
			break
		}
		switch t {
		case fInput:
			s.write(p)
		case fResize:
			if cols, rows, ok := parseResize(p); ok && cols > 0 && rows > 0 {
				s.resize(cols, rows, cl)
			}
		}
	}
	s.mu.Lock()
	s.dropClient(cl)
	s.mu.Unlock()
}

// 在 s.mu 下调用
func (s *session) dropClient(cl *client) {
	if cl.closed {
		return
	}
	cl.closed = true
	delete(s.clients, cl)
	close(cl.out)
}

// 在 s.mu 下调用：发不出去 (客户端卡住了) 就断开它
func (s *session) send(cl *client, b []byte) {
	if cl.closed {
		return
	}
	if cl.pending.Load() > clientBytes {
		log.Printf("会话 %s：客户端太慢，断开", s.id)
		s.dropClient(cl)
		return
	}
	select {
	case cl.out <- b:
		cl.pending.Add(int64(len(b)))
	default:
		log.Printf("会话 %s：客户端太慢，断开", s.id)
		s.dropClient(cl)
	}
}

func (cl *client) writeLoop() {
	broken := false
	for b := range cl.out {
		if broken {
			continue
		}
		cl.conn.SetWriteDeadline(time.Now().Add(writeDeadline))
		_, err := cl.conn.Write(b)
		cl.pending.Add(-int64(len(b)))
		if err != nil {
			broken = true
			cl.conn.Close()
		}
	}
	cl.conn.Close()
}

func (s *session) write(p []byte) {
	s.mu.Lock()
	s.lastIn = time.Now()
	s.mu.Unlock()
	s.inMu.Lock()
	defer s.inMu.Unlock()
	s.p.Write(p)
}

// resize：from 改了终端大小。记在输出的当前位置 (补发时照着重放)，告诉别的要大小的客户端 (from 自己已经改过了)
func (s *session) resize(cols, rows int, from *client) {
	s.mu.Lock()
	if cols == s.cols && rows == s.rows {
		s.mu.Unlock()
		return
	}
	s.cols, s.rows = cols, rows
	s.ring.mark(cols, rows)
	s.unsaved = true
	f := sizeFrame(cols, rows)
	for cl := range s.clients {
		if cl != from && cl.sizes {
			s.send(cl, f)
		}
	}
	s.mu.Unlock()
	s.p.Resize(cols, rows)
}

func (s *session) run() {
	waited := make(chan int, 1)
	go func() {
		code, _ := s.p.Wait()
		waited <- code
		time.Sleep(150 * time.Millisecond) // 最后一点输出读完再关
		s.p.Close()
	}()
	buf := make([]byte, 32<<10)
	for {
		n, err := s.p.Read(buf)
		if n > 0 {
			chunk := append([]byte(nil), buf[:n]...)
			f := frame(fOutput, chunk)
			s.mu.Lock()
			s.ring.write(chunk)
			s.unsaved = true
			s.lastOut = time.Now()
			s.scanOsc(chunk)
			for cl := range s.clients {
				s.send(cl, f)
			}
			s.mu.Unlock()
		}
		if err != nil {
			break
		}
	}
	code := <-waited
	log.Printf("会话 %s 结束，退出码 %d", s.id, code)
	s.d.mu.Lock()
	delete(s.d.sessions, s.id)
	s.d.lastBusy = time.Now()
	s.d.mu.Unlock()
	s.mu.Lock()
	s.exited = true
	f := jsonFrame(fMsg, Msg{Type: "exit", ID: s.id, Code: code})
	for cl := range s.clients {
		s.send(cl, f)
		s.dropClient(cl)
	}
	s.mu.Unlock()
	s.flush() // 最后一点输出也写上 (过一会儿才删：这期间关了机，恢复时有)
	s.d.ended(s)
}

// 从输出里记下终端标题 (OSC 0 / 2：ESC ] 0 ; 标题 BEL) 和当前目录 (OSC 9;9：ESC ] 9 ; 9 ; 路径 BEL，Windows Terminal 的写法，
// 默认的 shell 每次显示提示符时发一次，见 shellCmdline；也认 OSC 7 file://主机/路径)，列表里显示。跨两块输出的不管
func (s *session) scanOsc(p []byte) {
	for i := 0; i+2 < len(p); i++ {
		if p[i] != 0x1b || p[i+1] != ']' {
			continue
		}
		for j := i + 2; j < len(p) && j-i < 4096; j++ {
			if p[j] != 0x07 && !(p[j] == 0x1b && j+1 < len(p) && p[j+1] == '\\') {
				continue
			}
			v := string(p[i+2 : j])
			switch {
			case strings.HasPrefix(v, "0;") || strings.HasPrefix(v, "2;"):
				if len(v) <= 258 {
					s.title = v[2:]
				}
			case strings.HasPrefix(v, "9;9;"):
				s.cwd = strings.Trim(v[4:], `"`)
			case strings.HasPrefix(v, "7;file://"):
				if u, err := url.Parse(v[2:]); err == nil && u.Path != "" {
					s.cwd = osPath(u.Path)
				}
			}
			i = j
			break
		}
	}
}

// OSC 7 里的路径 → 本机的写法 (Windows：/D:/x → D:\x)
func osPath(p string) string {
	if runtime.GOOS == "windows" {
		p = strings.TrimPrefix(p, "/")
		if len(p) >= 2 && p[1] == ':' {
			p = strings.ReplaceAll(p, "/", `\`)
		}
	}
	return p
}
