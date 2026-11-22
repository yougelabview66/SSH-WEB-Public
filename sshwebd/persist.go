package main

// 常驻会话存到硬盘 (1.0.0 起)：电脑重启、守护进程被结束 (关机、升级、崩溃) 以后，下次有人接这个会话时
// 在原来的目录重新打开它 (同样的会话号、创建时间、shell)，补发之前的输出，后面加一行说明。
// 里面原来在跑的程序回不来 (进程没法存)：SSH-WEB 接上时再按它记着的继续 Agent 的对话 (见 SSH-WEB 的 lib/session/daemon.js)。
// 重启后不会一下子把存着的会话全开起来：哪个有人接 (SSH-WEB 的标签重连、选择框里选、attach) 才恢复哪个。
//
// 每个会话两个文件，在 ~/.ssh-web/sessions/ 下，文件名是会话的创建时间 (毫秒)：
//   <创建时间>.json：会话号、要的 shell、目录、大小、环境变量。变了才写 (先写 .tmp 再改名)
//   <创建时间>.out ：输出，帧格式同 proto.go：开头一帧 B (8 字节：这段输出从第几个字节开始)，之后 O = 输出、Z = 终端大小变了。
//                    每秒把新的追加到后面；比两倍缓冲还大了就按内存里的缓冲重写一遍
// 什么时候删：
//   - 被结束 (kill：关标签时选了结束会话、选择框里删除) 和 quit -f (不带 keep)：马上删
//   - 会话自己结束 (exit)：过一分钟再删。关机时系统会先结束会话里的 shell，那不是你自己退出的，不能马上删；
//     守护进程正常退出 (没事做了、quit) 前把还没到时间的删掉
//   - 收到 SIGTERM / SIGHUP (Linux / macOS 关机、注销) 和 quit -f 带 keep (SSH-WEB 换新版)：把没写的写完，一个都不删

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const fBase = 'B' // .out 文件开头：这段输出从第几个字节开始 (8 字节，大端)

var (
	saveEvery = envDuration("SSHWEBD_SAVE", time.Second)  // 多久写一次硬盘
	endGrace  = envDuration("SSHWEBD_GRACE", time.Minute) // 会话自己结束后过多久删存的
)

func envDuration(name string, def time.Duration) time.Duration {
	if v, err := time.ParseDuration(os.Getenv(name)); err == nil && v > 0 {
		return v
	}
	return def
}

func sessionsDir() string { return filepath.Join(dataDir(), "sessions") }

// savedMeta：<创建时间>.json 的内容
type savedMeta struct {
	ID      string            `json:"id"`
	Shell   string            `json:"shell"` // 新建时要的 shell (Request.Shell 原样，恢复时照它再开)
	Name    string            `json:"name"`  // 实际开的 (列表里显示的)
	Cwd     string            `json:"cwd"`
	Env     map[string]string `json:"env,omitempty"` // 新建时要的额外环境变量 (Request.Env)
	Created int64             `json:"created"`
	Cols    int               `json:"cols"`
	Rows    int               `json:"rows"`
	saved   int64             // .out 最后修改的时间 (读的时候填，列表里当最近输出)
}

// sessStore：一个会话存在硬盘上的那两个文件
type sessStore struct {
	mu         sync.Mutex
	base       string   // 文件路径，不带扩展名
	f          *os.File // .out，追加写；nil = 下次整个重写
	size       int64    // .out 现在多大
	pos        int64    // 已经写到输出的第几个字节
	cols, rows int      // 最后写进去的终端大小
	meta       []byte   // 最后写的 .json
	gone       bool     // 删掉了 / 不再写
	failed     bool     // 写失败了 (日志只记一次，写成功了再清掉)
}

func (d *daemon) newStore(created int64) *sessStore {
	return &sessStore{base: filepath.Join(sessionsDir(), strconv.FormatInt(created, 10))}
}

// remove：删掉存的 (以后也不再写)
func (st *sessStore) remove() {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.gone = true
	if st.f != nil {
		st.f.Close()
		st.f = nil
	}
	for _, ext := range []string{".out", ".json", ".out.tmp", ".json.tmp"} {
		os.Remove(st.base + ext)
	}
}

// close：不再写，文件留着 (关机、升级时：下次恢复用)
func (st *sessStore) close() {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.gone = true
	if st.f != nil {
		st.f.Close()
		st.f = nil
	}
}

// 在 s.mu 下调用：会话信息 (变了才写 .json)。Linux 上目录读 shell 进程自己的 (cwd 参数)，没有就用 shell 报的
func (s *session) metaJSON(cwd string) []byte {
	if cwd == "" {
		cwd = s.cwd
	}
	b, _ := json.Marshal(savedMeta{ID: s.id, Shell: s.reqShell, Name: s.shell, Cwd: cwd, Env: s.reqEnv,
		Created: s.created.UnixMilli(), Cols: s.cols, Rows: s.rows})
	return b
}

// flush：还没写的输出、大小变化写到硬盘 (存盘的定时器每秒调一次；会话结束、关机前也调)
func (s *session) flush() {
	st := s.st
	if st == nil {
		return
	}
	cwd := ""
	if s.p != nil {
		cwd = procCwd(s.p.Pid())
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.gone {
		return
	}
	s.mu.Lock()
	meta := s.metaJSON(cwd)
	if !s.unsaved && st.f != nil && bytes.Equal(meta, st.meta) {
		s.mu.Unlock()
		return
	}
	s.unsaved = false
	r := s.ring
	full := st.f == nil || st.pos < r.start() || st.pos > r.total || st.size > int64(2*r.max)
	var recs []byte
	add := func(start int64, data []byte, marks []sizeMark) {
		for _, f := range replayFrames(start, data, marks, 1<<20) {
			recs = append(recs, f...)
		}
	}
	if full {
		start, data := r.since(nil)
		var b [8]byte
		binary.BigEndian.PutUint64(b[:], uint64(start))
		recs = append(recs, frame(fBase, b[:])...)
		add(start, data, r.marksFrom(start))
	} else {
		start, data := r.since(&st.pos)
		marks := r.marksFrom(start)
		if len(marks) > 0 && marks[0].cols == st.cols && marks[0].rows == st.rows { // 开头那个大小已经写过了
			marks = marks[1:]
		}
		add(start, data, marks)
	}
	end, cols, rows := r.total, s.cols, s.rows
	s.mu.Unlock()

	fail := func(what string, err error) {
		if st.f != nil {
			st.f.Close()
			st.f = nil // 下次整个重写
		}
		if !st.failed {
			log.Printf("会话 %s：%s失败 (之后每秒再试)：%v", s.id, what, err)
		}
		st.failed = true
	}
	os.MkdirAll(sessionsDir(), 0o700)
	if full {
		if st.f != nil {
			st.f.Close() // Windows 上开着的文件改名换不掉
			st.f = nil
		}
		if err := writeAtomic(st.base+".out", recs); err != nil {
			fail("存输出", err)
			return
		}
		f, err := os.OpenFile(st.base+".out", os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			fail("存输出", err)
			return
		}
		st.f, st.size = f, int64(len(recs))
	} else if len(recs) > 0 {
		n, err := st.f.Write(recs)
		st.size += int64(n)
		if err != nil {
			fail("存输出", err)
			return
		}
	}
	st.pos, st.cols, st.rows = end, cols, rows
	if !bytes.Equal(meta, st.meta) {
		if err := writeAtomic(st.base+".json", meta); err != nil {
			fail("存会话信息", err)
			return
		}
		st.meta = meta
	}
	st.failed = false
}

// 先写 .tmp 再改名：写到一半关机也不会留下半个文件
func writeAtomic(path string, b []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// replayFrames：从 start 开始的输出 data，在 marks (见 ring.marksFrom) 的位置插上 Z (终端大小变了)，输出切成最多 chunk 字节一帧。
// 接上时补发 (见 daemon.attach) 和存到硬盘都用它
func replayFrames(start int64, data []byte, marks []sizeMark, chunk int) [][]byte {
	var out [][]byte
	pos := start
	for len(data) > 0 || len(marks) > 0 {
		if len(marks) > 0 && marks[0].at <= pos {
			out = append(out, sizeFrame(marks[0].cols, marks[0].rows))
			marks = marks[1:]
			continue
		}
		n := min(len(data), chunk)
		if len(marks) > 0 {
			n = min(n, int(marks[0].at-pos))
		}
		out = append(out, frame(fOutput, data[:n]))
		data, pos = data[n:], pos+int64(n)
	}
	return out
}

// loadRing：读 .out 还原成一个缓冲 (输出的位置、大小变化都照原样)。读到半截的帧 (写到一半关机) 就停
func loadRing(path string, max int) *ring {
	r := newRing(max)
	b, err := os.ReadFile(path)
	if err != nil {
		return r
	}
	for len(b) >= 5 {
		n := int(binary.BigEndian.Uint32(b[1:5]))
		if n > maxFrame || len(b) < 5+n {
			break
		}
		t, p := b[0], b[5:5+n]
		b = b[5+n:]
		switch t {
		case fBase:
			if len(p) == 8 && len(r.buf) == 0 {
				r.total = int64(binary.BigEndian.Uint64(p))
			}
		case fOutput:
			r.write(p)
		case fSize:
			if cols, rows, ok := parseResize(p); ok && cols > 0 && rows > 0 {
				r.mark(cols, rows)
			}
		}
	}
	return r
}

// loadSaved：守护进程启动时读硬盘上存着的会话 (电脑重启、守护进程被结束前开着的)，有人接时再恢复 (见 restore)。
// 只有拿到了监听的守护进程才调 (别的进程不碰这些文件)。没配对的、写到一半的临时文件删掉
func (d *daemon) loadSaved() {
	dir := sessionsDir()
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	metas := map[string]bool{}
	for _, e := range ents {
		name := e.Name()
		switch {
		case strings.HasSuffix(name, ".tmp"):
			os.Remove(filepath.Join(dir, name))
		case strings.HasSuffix(name, ".json"):
			base := strings.TrimSuffix(name, ".json")
			b, err := os.ReadFile(filepath.Join(dir, name))
			var m savedMeta
			if err != nil || json.Unmarshal(b, &m) != nil || m.ID == "" || len(m.ID) > 64 || strconv.FormatInt(m.Created, 10) != base {
				os.Remove(filepath.Join(dir, name))
				os.Remove(filepath.Join(dir, base+".out"))
				continue
			}
			if st, err := os.Stat(filepath.Join(dir, base+".out")); err == nil {
				m.saved = st.ModTime().UnixMilli()
			}
			// 同一个会话号存了两份 (不该有)：留新的
			if old := d.saved[m.ID]; old != nil {
				drop := old
				if m.Created < old.Created {
					drop = &m
				}
				d.newStore(drop.Created).remove()
				if drop == old {
					d.saved[m.ID] = &m
				}
			} else {
				d.saved[m.ID] = &m
			}
			metas[base] = true
		}
	}
	for _, e := range ents { // 没有 .json 的 .out
		if base, ok := strings.CutSuffix(e.Name(), ".out"); ok && !metas[base] {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	if len(d.saved) > 0 {
		ids := make([]string, 0, len(d.saved))
		for id := range d.saved {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		log.Printf("硬盘上存着 %d 个会话 (%s)，有人接时在原来的目录重新打开", len(ids), strings.Join(ids, " "))
	}
}

// 在 d.mu 下调用：存着、还没恢复的会话 (列表里单独列出来)
func (d *daemon) savedList() []SessionInfo {
	out := make([]SessionInfo, 0, len(d.saved))
	for _, m := range d.saved {
		out = append(out, SessionInfo{ID: m.ID, Shell: m.Name, Cwd: m.Cwd, Created: m.Created, LastOutput: m.saved, Cols: m.Cols, Rows: m.Rows})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Created < out[j].Created })
	return out
}

// 在 d.mu 下调用：创建时间 (也是文件名) 有没有被用着
func (d *daemon) createdUsed(ms int64) bool {
	for _, s := range d.sessions {
		if s.created.UnixMilli() == ms {
			return true
		}
	}
	for _, m := range d.saved {
		if m.Created == ms {
			return true
		}
	}
	_, pending := d.pendingDel[d.newStore(ms).base]
	return pending
}

// 在 d.mu 下调用：恢复一个存着的会话。在原来的目录 (没了就主目录) 用原来的 shell 重新开，会话号、创建时间不变
// (SSH-WEB 按这两个认会话，记着的标签名、Agent 的对话都对得上)；之前的输出放回缓冲，后面加一段说明
func (d *daemon) restore(m *savedMeta, req Request) (*session, error) {
	st := d.newStore(m.Created)
	r := loadRing(st.base+".out", d.bufSize)
	cols, rows := m.Cols, m.Rows
	if cols <= 0 || rows <= 0 {
		cols, rows = 120, 30
	}
	r.mark(cols, rows)
	cwd := m.Cwd
	if fi, err := os.Stat(cwd); cwd == "" || err != nil || !fi.IsDir() {
		cwd = homeDir()
	}
	env := map[string]string{}
	for k, v := range m.Env {
		env[k] = v
	}
	for k, v := range req.Env { // 这次接上的客户端带的 (SSH-WEB 的标签标记) 优先
		env[k] = v
	}
	reqEnv := map[string]string{}
	for k, v := range env {
		reqEnv[k] = v
	}
	env["SSHWEBD_SESSION"] = m.ID
	env["SSHWEBD_STARTED"] = strconv.FormatInt(m.Created, 10) // 同原来的：SSH-WEB 认进程时按它
	p, shell, err := startPty(m.Shell, cwd, env, cols, rows)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	pos := r.total
	r.write(restoreBanner(rows, now))
	s := &session{d: d, id: m.ID, shell: shell, cwd: cwd, created: time.UnixMilli(m.Created), p: p, ring: r,
		clients: map[*client]struct{}{}, cols: cols, rows: rows, reqShell: m.Shell, reqEnv: reqEnv,
		st: st, unsaved: true, restoredAt: now.UnixMilli(), restoredPos: pos}
	delete(d.saved, m.ID)
	d.sessions[m.ID] = s
	log.Printf("恢复会话 %s：%s (pid %d，%dx%d，目录 %s，之前的输出 %d 字节)", m.ID, shell, p.Pid(), cols, rows, cwd, len(r.buf))
	go s.run()
	return s, nil
}

// 恢复时接在之前的输出后面的一段：先把终端恢复成普通状态 (重启前可能停在全屏程序的备用屏幕里、开着鼠标 / 粘贴模式、光标藏着)，
// 在最底下另起一行写说明。Windows 的 ConPTY 开起来会先清屏：把上面的内容整屏推进滚动历史，往上翻还看得到
func restoreBanner(rows int, at time.Time) []byte {
	var b strings.Builder
	b.WriteString("\x1b[?1049l\x1b[r\x1b[0m\x1b[?25h\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l\x1b[?2026l\x1b[<99u\x1b[0 q")
	b.WriteString("\x1b[999B\r\n\x1b[33m—— " + at.Format("01-02 15:04") + " 恢复了这个常驻会话：电脑重启过 (或 sshwebd 重新启动过)，上面是之前的输出，里面原来运行的程序已经结束 ——\x1b[0m\r\n")
	if runtime.GOOS == "windows" {
		b.WriteString(strings.Repeat("\r\n", rows) + "\x1b[H")
	}
	return []byte(b.String())
}

// 会话结束了：存的什么时候删 (见文件开头)
func (d *daemon) ended(s *session) {
	if s.st == nil {
		return
	}
	s.mu.Lock()
	killed := s.killed
	s.mu.Unlock()
	d.mu.Lock()
	defer d.mu.Unlock()
	switch {
	case d.noDelete:
		s.st.close()
	case killed:
		s.st.remove()
	default:
		st := s.st
		d.pendingDel[st.base] = time.AfterFunc(endGrace, func() {
			d.mu.Lock()
			_, still := d.pendingDel[st.base]
			delete(d.pendingDel, st.base)
			keep := d.noDelete
			d.mu.Unlock()
			if still && !keep {
				st.remove()
			}
		})
	}
}

// 守护进程正常退出前 (没事做了、quit)：自己结束的会话不用再等，存的删掉
func (d *daemon) dropPending() {
	d.mu.Lock()
	bases := make([]string, 0, len(d.pendingDel))
	for b, t := range d.pendingDel {
		t.Stop()
		bases = append(bases, b)
	}
	d.pendingDel = map[string]*time.Timer{}
	d.mu.Unlock()
	for _, b := range bases {
		(&sessStore{base: b}).remove()
	}
}

func (d *daemon) saveLoop() {
	t := time.NewTicker(saveEvery)
	defer t.Stop()
	for {
		select {
		case <-d.quit:
			return
		case <-t.C:
		}
		for _, s := range d.live() {
			s.flush()
		}
	}
}

func (d *daemon) live() []*session {
	d.mu.Lock()
	defer d.mu.Unlock()
	ss := make([]*session, 0, len(d.sessions))
	for _, s := range d.sessions {
		ss = append(ss, s)
	}
	return ss
}

// 关机 / 注销 (SIGTERM、SIGHUP)：没写的写完就退出，存的一个都不删 (会话里的 shell 可能正被系统结束，那不是你自己退出的)
func (d *daemon) shutdown(why string) {
	d.mu.Lock()
	d.noDelete = true
	d.mu.Unlock()
	for _, s := range d.live() {
		s.flush()
	}
	log.Printf("%s：会话都存好了，退出", why)
}
