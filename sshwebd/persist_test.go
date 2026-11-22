//go:build !windows

package main

// 会话存到硬盘 (1.0.0，见 persist.go)：守护进程被直接杀掉 (同电脑断电、重启) 后，有人接时在原来的目录重新打开、补发之前的输出；
// 被结束的、自己退出的删掉；quit -f 带 keep 留着；收到 SIGTERM 时没写的写完

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// 守护进程的 pid (ping 回的)
func daemonPid(t *testing.T, home string) int {
	t.Helper()
	c := startBridge(t, home)
	defer c.close()
	c.req(Request{Op: "ping"})
	waitFor(t, "ping", func() bool { return c.lastMsg("hello") != nil })
	return c.lastMsg("hello").PID
}

// 守护进程被直接杀掉 (同断电)：等它的 socket 没人听了
func killDaemon(t *testing.T, home string, sig syscall.Signal) {
	t.Helper()
	syscall.Kill(daemonPid(t, home), sig)
	waitFor(t, "守护进程退出", func() bool {
		c, err := dialEnv(home)
		if err == nil {
			c.Close()
		}
		return err != nil
	})
}

func listOf(t *testing.T, home string) *Msg {
	t.Helper()
	c := startBridge(t, home)
	defer c.close()
	c.req(Request{Op: "list"})
	waitFor(t, "列表", func() bool { return c.lastMsg("list") != nil })
	return c.lastMsg("list")
}

func savedFiles(home string) []string {
	ents, _ := os.ReadDir(filepath.Join(home, "sessions"))
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

func TestPersistRestore(t *testing.T) {
	home := t.TempDir()
	work := t.TempDir()
	sub := filepath.Join(work, "proj")
	os.Mkdir(sub, 0o755)
	sub, _ = filepath.EvalSymlinks(sub) // /proc 里读到的是真实路径
	b := startBridge(t, home)
	// shell 用 sh (登录 shell 的写法，同 SSH-WEB 不指定时)：/bin/sh 这种当整条命令，外面还套一层 sh -c，目录读的是外面那层
	b.req(Request{Op: "attach", Shell: "sh", Cwd: work, Cols: 90, Rows: 25, Env: map[string]string{"LC_SSHWEB": "tab-1"}, Tag: "tab-1", Sizes: true})
	waitFor(t, "attached", func() bool { return b.lastMsg("attached") != nil })
	a := b.lastMsg("attached")
	b.typ("cd " + sub + "; echo before-$((6*7))\r")
	waitFor(t, "命令输出", func() bool { return strings.Contains(b.text(), "before-42") })
	time.Sleep(1500 * time.Millisecond) // 每秒存一次
	got := a.Start + b.received()

	killDaemon(t, home, syscall.SIGKILL)
	<-b.done
	b.close()

	// 重启以后：列表里是存着的，不是在跑的
	l := listOf(t, home)
	if len(l.Sessions) != 0 || len(l.Saved) != 1 || l.Saved[0].ID != "1" || l.Saved[0].Created != a.At || l.Saved[0].Cwd != sub || l.Saved[0].LastOutput == 0 {
		t.Fatalf("重启后的列表：在跑的 %+v，存着的 %+v (目录应该是 %s)", l.Sessions, l.Saved, sub)
	}
	// 接上 (带着重启前收到的位置)：恢复，只补说明和新的 shell 的输出
	zero := int64(0)
	b2 := startBridge(t, home)
	b2.req(Request{Op: "attach", ID: "1", Since: &got, Epoch: &zero, Cols: 90, Rows: 25, Tag: "tab-1", Sizes: true})
	waitFor(t, "attached", func() bool { return b2.lastMsg("attached") != nil })
	a2 := b2.lastMsg("attached")
	if !a2.Restored || !a2.Created || a2.At != a.At || a2.Epoch == 0 || a2.Start != got {
		t.Fatalf("恢复：%+v (原来的创建时间 %d，收到 %d)", a2, a.At, got)
	}
	waitFor(t, "恢复的说明", func() bool { return strings.Contains(b2.text(), "恢复了这个常驻会话") })
	if strings.Contains(b2.text(), "before-42") {
		t.Fatal("重启前已经收到过的不该再发")
	}
	b2.typ("pwd; echo started=$SSHWEBD_STARTED tag=$LC_SSHWEB\r")
	waitFor(t, "在原来的目录、原来的创建时间", func() bool {
		return strings.Contains(b2.text(), sub+"\r\n") && strings.Contains(b2.text(), "started="+strconv.FormatInt(a.At, 10)+" tag=tab-1")
	})
	// 第二个客户端不带 since：重启前的输出、说明都补发；它不是恢复的那个
	b3 := startBridge(t, home)
	b3.req(Request{Op: "attach", ID: "1", NoCreate: true, Cols: 90, Rows: 25, Tag: "tab-2"})
	waitFor(t, "全部补发", func() bool {
		x := b3.text()
		return strings.Contains(x, "before-42") && strings.Contains(x, "恢复了这个常驻会话") && strings.Index(x, "before-42") < strings.Index(x, "恢复了这个常驻会话")
	})
	if m := b3.lastMsg("attached"); m.Restored || m.Created || m.Epoch != a2.Epoch {
		t.Fatalf("后接上的不算恢复：%+v", m)
	}
	// 恢复以后断开重连 (带着这次的 epoch)：只补没收到的，说明不再发
	pos := a2.Start + b2.received()
	b2.close()
	b4 := startBridge(t, home)
	b4.req(Request{Op: "attach", ID: "1", Since: &pos, Epoch: &a2.Epoch, Cols: 90, Rows: 25, Tag: "tab-1", Sizes: true})
	waitFor(t, "attached", func() bool { return b4.lastMsg("attached") != nil })
	b4.typ("echo again-$((5+5))\r")
	waitFor(t, "重连后的输出", func() bool { return strings.Contains(b4.text(), "again-10") })
	if strings.Contains(b4.text(), "恢复了这个常驻会话") || b4.lastMsg("attached").Restored {
		t.Fatalf("恢复以后的重连不该再补说明：%q", b4.text())
	}
	b4.close()
	// 恢复以前的位置比存下来的还靠后 (最后一点没来得及存)：从说明那里接着发
	far := pos + 100000
	b5 := startBridge(t, home)
	b5.req(Request{Op: "attach", ID: "1", Since: &far, Epoch: &zero, Cols: 90, Rows: 25, Tag: "tab-1", Sizes: true})
	waitFor(t, "从说明接着补发", func() bool { return strings.Contains(b5.text(), "恢复了这个常驻会话") && strings.Contains(b5.text(), "again-10") })
	if m := b5.lastMsg("attached"); m.Start != got {
		t.Fatalf("应该从说明的位置 %d 开始补：%+v", got, m)
	}
	b5.close()

	// 自己退出：守护进程没事做了正常退出时，存的删掉 (不留到下次恢复)
	b3.typ("exit\r")
	waitFor(t, "退出", func() bool { return b3.lastMsg("exit") != nil })
	<-b3.done
	b3.close()
	// 不能一直去连它看退没退 (每连一次它都重新计空闲时间)：正常退出时 socket 文件会删掉
	waitFor(t, "守护进程没事做了退出", func() bool {
		_, err := os.Stat(filepath.Join(home, "sshwebd.sock"))
		return os.IsNotExist(err)
	})
	if f := savedFiles(home); len(f) != 0 {
		t.Fatalf("自己退出的会话存的应该删了：%v", f)
	}
	if l := listOf(t, home); len(l.Saved) != 0 {
		t.Fatalf("自己退出的会话不该再恢复：%+v", l.Saved)
	}
}

// 存着的会话：kill 删掉；新建的不占它的会话号；quit -f 带 keep 留着 (在跑的也存好)，不带 keep 全删
func TestPersistKillQuit(t *testing.T) {
	home := t.TempDir()
	mk := func(want string) *bridge {
		b := startBridge(t, home)
		b.req(Request{Op: "attach", Shell: "/bin/sh", Cols: 80, Rows: 24})
		waitFor(t, "attached", func() bool { return b.lastMsg("attached") != nil })
		if id := b.lastMsg("attached").ID; id != want {
			t.Fatalf("新建的会话号是 %s，应该是 %s", id, want)
		}
		return b
	}
	b1, b2 := mk("1"), mk("2")
	b1.typ("echo one\r")
	b2.typ("echo two\r")
	waitFor(t, "输出", func() bool { return strings.Contains(b1.text(), "one") && strings.Contains(b2.text(), "two") })
	time.Sleep(1500 * time.Millisecond)
	killDaemon(t, home, syscall.SIGKILL)
	b1.close()
	b2.close()

	c := startBridge(t, home)
	c.req(Request{Op: "kill", ID: "2"})
	waitFor(t, "kill 存着的", func() bool { return c.lastMsg("ok") != nil })
	c.close()
	if l := listOf(t, home); len(l.Saved) != 1 || l.Saved[0].ID != "1" {
		t.Fatalf("删掉 2 以后存着的：%+v", l.Saved)
	}
	b3 := mk("2") // 1 还存着：新建的不用它的号
	b3.typ("echo three\r")
	waitFor(t, "输出", func() bool { return strings.Contains(b3.text(), "three") })

	// quit -f 带 keep (SSH-WEB 换新版)：在跑的 2 存好、存着的 1 留着，下次都能恢复
	q := startBridge(t, home)
	q.req(Request{Op: "quit", Force: true, Keep: true})
	waitFor(t, "quit", func() bool { return q.lastMsg("ok") != nil })
	q.close()
	<-b3.done
	b3.close()
	l := listOf(t, home)
	if len(l.Sessions) != 0 || len(l.Saved) != 2 {
		t.Fatalf("quit -f 带 keep 以后：在跑的 %+v，存着的 %+v", l.Sessions, l.Saved)
	}
	r := startBridge(t, home)
	r.req(Request{Op: "attach", ID: "2", Cols: 80, Rows: 24})
	waitFor(t, "恢复 2", func() bool { return strings.Contains(r.text(), "three") && strings.Contains(r.text(), "恢复了这个常驻会话") })

	// quit -f 不带 keep：在跑的、存着的都删
	q2 := startBridge(t, home)
	q2.req(Request{Op: "quit", Force: true})
	waitFor(t, "quit", func() bool { return q2.lastMsg("ok") != nil })
	q2.close()
	<-r.done
	r.close()
	waitFor(t, "都删了", func() bool { return len(savedFiles(home)) == 0 })
}

// 收到 SIGTERM (关机)：还没到每秒存一次的时候也先写完再退出
func TestPersistSigterm(t *testing.T) {
	testEnv = []string{"SSHWEBD_SAVE=1h"}
	defer func() { testEnv = nil }()
	home := t.TempDir()
	b := startBridge(t, home)
	b.req(Request{Op: "attach", Shell: "/bin/sh", Cols: 80, Rows: 24})
	waitFor(t, "attached", func() bool { return b.lastMsg("attached") != nil })
	b.typ("echo late-$((3*3))\r")
	waitFor(t, "输出", func() bool { return strings.Contains(b.text(), "late-9") })
	killDaemon(t, home, syscall.SIGTERM)
	b.close()
	r := startBridge(t, home)
	defer r.close()
	r.req(Request{Op: "attach", ID: "1", Cols: 80, Rows: 24})
	waitFor(t, "关机前的输出存下来了", func() bool { return strings.Contains(r.text(), "late-9") && strings.Contains(r.text(), "恢复了这个常驻会话") })
	log, _ := os.ReadFile(filepath.Join(home, "sshwebd.log"))
	if !strings.Contains(string(log), "会话都存好了") {
		t.Fatalf("日志：%s", log)
	}
	r.typ("exit\r")
	waitFor(t, "退出", func() bool { return r.lastMsg("exit") != nil })
}

// 存的格式：分几次追加 (中间改过大小)、超过缓冲重写，读回来和内存里的一样 (输出、位置、大小变化)
func TestPersistFormat(t *testing.T) {
	os.Setenv("SSHWEBD_HOME", t.TempDir())
	defer os.Unsetenv("SSHWEBD_HOME")
	s := &session{id: "x", ring: newRing(4000), cols: 80, rows: 24, created: time.UnixMilli(1)}
	s.ring.mark(80, 24)
	s.st = (&daemon{}).newStore(1)
	check := func(what string) {
		t.Helper()
		s.unsaved = true
		s.flush()
		r := loadRing(s.st.base+".out", 4000)
		// 缓冲满了丢前面的时机跟着每次写多少走，读回来的开头可能和内存里的不一样 (都不超过上限、都是最新的那段)：
		// 比两边都有的那段，大小变化按补发时用的比 (那一刻的大小 + 之后的每一次)
		if r.total != s.ring.total || len(r.buf) < min(int(r.total), 4000/2) {
			t.Fatalf("%s：读回来的位置不对：%d 字节 total %d/%d", what, len(r.buf), r.total, s.ring.total)
		}
		from := max(r.start(), s.ring.start())
		_, a := r.since(&from)
		_, b := s.ring.since(&from)
		got, want := r.marksFrom(from), s.ring.marksFrom(from)
		if !bytes.Equal(a, b) || len(got) != len(want) {
			t.Fatalf("%s：读回来的不一样：%d/%d 字节 total %d/%d，大小 %+v / %+v", what, len(r.buf), len(s.ring.buf), r.total, s.ring.total, got, want)
		}
		for i, m := range got {
			if m != want[i] {
				t.Fatalf("%s：大小变化不一样：%+v / %+v", what, got, want)
			}
		}
	}
	s.ring.write([]byte("hello\n"))
	check("第一次")
	s.ring.write([]byte("world\n"))
	s.cols, s.rows = 100, 30
	s.ring.mark(100, 30)
	s.ring.write([]byte("after resize\n"))
	check("追加")
	s.cols, s.rows = 90, 20
	s.ring.mark(90, 20) // 没有新输出、只改了大小
	check("只改大小")
	for i := 0; i < 50; i++ {
		s.ring.write([]byte(strings.Repeat("x", 99) + "\n")) // 超过缓冲：前面的丢掉，存的整个重写
		if i%7 == 0 {
			check("超过缓冲 " + strconv.Itoa(i))
		}
	}
	check("最后")
	if st, _ := os.Stat(s.st.base + ".out"); st.Size() > 3*4000 {
		t.Fatalf("文件没有按缓冲重写：%d 字节", st.Size())
	}
}

// 1.0.1：主机正在关机时不恢复存着的会话、也不新开 (关机途中 SSH-WEB 重连上来，见 stopping.go)；开机后照常恢复
func TestPersistStopping(t *testing.T) {
	home := t.TempDir()
	flag := filepath.Join(t.TempDir(), "stopping")
	testEnv = []string{"SSHWEBD_STOPPING=" + flag}
	defer func() { testEnv = nil }()
	b := startBridge(t, home)
	b.req(Request{Op: "attach", Shell: "/bin/sh", Cols: 80, Rows: 24})
	waitFor(t, "attached", func() bool { return b.lastMsg("attached") != nil })
	b.typ("echo kept-$((4*4))\r")
	waitFor(t, "输出", func() bool { return strings.Contains(b.text(), "kept-16") })
	// 关机：先结束守护进程，接着系统还在关
	os.WriteFile(flag, nil, 0o600)
	b2 := startBridge(t, home)
	b2.req(Request{Op: "attach", ID: "1", NoCreate: true, Cols: 80, Rows: 24})
	time.Sleep(300 * time.Millisecond)
	if b2.lastMsg("attached") == nil {
		t.Fatal("还开着的会话关机时也要能接上")
	}
	b2.close()
	killDaemon(t, home, syscall.SIGTERM)
	<-b.done
	b.close()
	for _, req := range []Request{{Op: "attach", ID: "1", Cols: 80, Rows: 24}, {Op: "attach", Shell: "/bin/sh", Cols: 80, Rows: 24}} {
		r := startBridge(t, home)
		r.req(req)
		waitFor(t, "关机时报错", func() bool { return r.lastMsg("error") != nil })
		if m := r.lastMsg("error"); !m.Stopping || r.lastMsg("attached") != nil {
			t.Fatalf("关机时 %+v：%+v", req, m)
		}
		r.close()
	}
	if l := listOf(t, home); len(l.Sessions) != 0 || len(l.Saved) != 1 {
		t.Fatalf("关机时没恢复也没新开：在跑的 %+v，存着的 %+v", l.Sessions, l.Saved)
	}
	// 开机后：照常恢复
	os.Remove(flag)
	r := startBridge(t, home)
	defer r.close()
	r.req(Request{Op: "attach", ID: "1", Cols: 80, Rows: 24})
	waitFor(t, "开机后恢复", func() bool { return strings.Contains(r.text(), "kept-16") && strings.Contains(r.text(), "恢复了这个常驻会话") })
	if !r.lastMsg("attached").Restored {
		t.Fatal("开机后应该是恢复的")
	}
	r.typ("exit\r")
	waitFor(t, "退出", func() bool { return r.lastMsg("exit") != nil })
}
