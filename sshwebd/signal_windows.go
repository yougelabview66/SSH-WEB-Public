//go:build windows

package main

// Windows：守护进程没有控制台 (DETACHED_PROCESS)，关机时收不到控制台事件，直接被结束。
// 存的靠每秒写一次 (见 persist.go)；会话里的 shell 先被系统结束的，过一分钟才删存的，守护进程在那之前就没了，存的还在
func onShutdown(*daemon) {}
