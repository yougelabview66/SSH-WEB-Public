package main

import (
	"os"
	"sync"
	"time"
)

// 主机正在关机 (1.0.1 起)：这时不恢复存着的会话、也不新开。关机时系统先结束各个登录会话 (守护进程收到 SIGTERM 存好退出)，
// 过一两秒 sshd 才停，这中间 SSH-WEB 看到常驻会话断了马上重连、又起一个守护进程，以前会把会话恢复一次、把 Agent 的继续命令
// 发出去，Agent 刚起来就被关机结束 —— 开机后历史里多一段、对话记录也可能被写坏 (项目负责人 2026-11-22 重启 NAS：SSH-WEB 在
// NAS 上，连自己很快，这个空当赶得上；云主机上实测登录会话 20:30:26 开始结束、sshd 20:30:28 才停)。
// SSHWEBD_STOPPING 是给测试用的：设了就看那个文件在不在
var (
	stopMu   sync.Mutex
	stopAt   time.Time
	stopLast bool
)

func systemStopping() bool {
	if f := os.Getenv("SSHWEBD_STOPPING"); f != "" {
		_, err := os.Stat(f)
		return err == nil
	}
	stopMu.Lock()
	defer stopMu.Unlock()
	if time.Since(stopAt) < time.Second { // 几个标签一起来接：一秒内问过就不再问
		return stopLast
	}
	stopLast, stopAt = hostStopping(), time.Now()
	return stopLast
}
