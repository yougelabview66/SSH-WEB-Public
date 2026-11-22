//go:build linux

package main

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

// systemd 的 is-system-running 在关机过程中是 stopping (不是 running 时退出码不是 0，照样打印状态)；
// 没有 systemd 的 (sysvinit 等) 看 runlevel：0 关机、6 重启。都问不出来当没在关机
func hostStopping() bool {
	run := func(name string, args ...string) string {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		out, _ := exec.CommandContext(ctx, name, args...).Output()
		return strings.TrimSpace(string(out))
	}
	if s := run("systemctl", "is-system-running"); s != "" && !strings.Contains(s, " ") {
		return s == "stopping"
	}
	if f := strings.Fields(run("runlevel")); len(f) == 2 {
		return f[1] == "0" || f[1] == "6"
	}
	return false
}
