package agent_test

import (
	"testing"

	"cyberstrike-ai/internal/agent"
	"cyberstrike-ai/internal/config"
	"cyberstrike-ai/internal/knowledge"
	"cyberstrike-ai/internal/mcp"
	"cyberstrike-ai/internal/mcp/builtin"

	"go.uber.org/zap"
)

func TestRegisteredKnowledgeToolsAreAvailableToDefaultAndSelectedRoles(t *testing.T) {
	logger := zap.NewNop()
	mcpServer := mcp.NewServer(logger)
	a := agent.NewAgent(&config.OpenAIConfig{APIKey: "test-key", BaseURL: "https://api.test.com/v1", Model: "test-model"},
		&config.AgentConfig{MaxIterations: 10}, mcpServer, nil, logger, 10)
	knowledge.RegisterKnowledgeTool(mcpServer, nil, nil, logger)
	for _, role := range [][]string{nil, {builtin.ToolSearchKnowledgeBase, builtin.ToolListKnowledgeRiskTypes}} {
		available := map[string]bool{}
		for _, tool := range a.ToolsForRole(role) {
			available[tool.Function.Name] = true
		}
		for _, name := range []string{builtin.ToolSearchKnowledgeBase, builtin.ToolListKnowledgeRiskTypes} {
			if !available[name] {
				t.Errorf("registered tool %s unavailable to role %v", name, role)
			}
		}
	}
	// Explicit role restrictions remain effective.
	for _, tool := range a.ToolsForRole([]string{builtin.ToolListKnowledgeRiskTypes}) {
		if tool.Function.Name == builtin.ToolSearchKnowledgeBase {
			t.Fatal("role restriction bypassed")
		}
	}
}