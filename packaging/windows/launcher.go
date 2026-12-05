// TEHarness's Windows console entry point. The runtime and app stay together
// when the extracted folder moves. os/exec preserves Windows argv and stdio.
package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
)

func run() int {
	self, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	root := filepath.Dir(self)
	args := []string{filepath.Join(root, "app", "bin", "teharness.mjs")}
	args = append(args, os.Args[1:]...)
	child := exec.Command(filepath.Join(root, "runtime", "node.exe"), args...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Both processes receive console Ctrl+C. Let the server flush its state
	// and use its exit status instead of exiting the launcher first.
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)
	if err := child.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode()
		}
		fmt.Fprintln(os.Stderr, "Could not start TEHarness:", err)
		return 1
	}
	return 0
}

func main() { os.Exit(run()) }
