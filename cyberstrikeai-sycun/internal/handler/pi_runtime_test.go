package handler

import (
	"os/exec"
	"testing"

	"cyberstrike-ai/internal/agentruntime"
)

func requirePiRuntime(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node not installed")
	}
	if _, err := agentruntime.ResolveWorker(""); err != nil {
		t.Skip("build runtime/pi before Pi integration tests")
	}
}