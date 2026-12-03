package attempt

import (
	"context"
	"testing"

	"github.com/ahkimkoo/hermes-taskboard/internal/hermes"
	"github.com/ahkimkoo/hermes-taskboard/internal/store"
	"github.com/ahkimkoo/hermes-taskboard/internal/userdir"
)

func TestResolveServerModelAutoUsesWeightedBackendModels(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "gpt-5.6-sol", LoadBalanceWeight: 3, MaxConcurrent: 100},
			{ID: "codex", BaseURL: h.httpSrv.URL, Model: "gpt-5.4", LoadBalanceWeight: 1, MaxConcurrent: 100},
		}
		return nil
	}); err != nil {
		t.Fatalf("seed servers: %v", err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{
		{ID: "ding", BaseURL: h.httpSrv.URL},
		{ID: "codex", BaseURL: h.httpSrv.URL},
	})

	counts := map[string]int{}
	for i := 0; i < 40; i++ {
		task := &store.Task{ID: "weighted-" + randSuffix(), Title: "weighted", Status: store.StatusPlan}
		if err := h.store.CreateTask(context.Background(), task); err != nil {
			t.Fatalf("create task: %v", err)
		}
		sv, model, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, "")
		if err != nil {
			t.Fatalf("resolve target: %v", err)
		}
		if model != sv.Model {
			t.Fatalf("resolved model %q differs from configured model %q", model, sv.Model)
		}
		counts[sv.ID]++
	}

	if counts["ding"] != 30 || counts["codex"] != 10 {
		t.Fatalf("weighted backend distribution = %#v, want ding=30 codex=10", counts)
	}
}

func TestResolveServerModelAutoPrefersOwnServerOnSharedIDCollision(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "duplicate", BaseURL: h.httpSrv.URL, Model: "own-model", LoadBalanceWeight: 1, MaxConcurrent: 10},
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.runner.Users.Create(&userdir.UserConfig{
		Username: "other-user", PasswordHash: "x",
		HermesServers: []userdir.HermesServer{
			{ID: "duplicate", BaseURL: h.httpSrv.URL, Model: "shared-model", LoadBalanceWeight: 99, MaxConcurrent: 10, Shared: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{{ID: "duplicate", BaseURL: h.httpSrv.URL}})
	task := &store.Task{ID: "collision", Title: "collision", Status: store.StatusPlan}

	sv, model, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, "")
	if err != nil {
		t.Fatal(err)
	}
	if sv.Model != "own-model" || model != "own-model" {
		t.Fatalf("auto routing selected colliding shared server: server=%q model=%q", sv.Model, model)
	}
}

func TestResolveServerModelSkipsUnhealthyWeightedBackend(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "dead", BaseURL: "http://127.0.0.1:1", Model: "dead-model", LoadBalanceWeight: 99, MaxConcurrent: 10},
			{ID: "healthy", BaseURL: h.httpSrv.URL, Model: "healthy-model", LoadBalanceWeight: 1, MaxConcurrent: 10},
		}
		return nil
	}); err != nil {
		t.Fatalf("seed servers: %v", err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{
		{ID: "dead", BaseURL: "http://127.0.0.1:1"},
		{ID: "healthy", BaseURL: h.httpSrv.URL},
	})
	task := &store.Task{ID: "health-fallback", Title: "health fallback", Status: store.StatusPlan}

	sv, model, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, "")
	if err != nil {
		t.Fatalf("resolve target: %v", err)
	}
	if sv.ID != "healthy" || model != "healthy-model" {
		t.Fatalf("health fallback target = %s/%s, want healthy/healthy-model", sv.ID, model)
	}
}

func TestResolveServerModelExplicitServerBypassesLoadBalancing(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "gpt-5.6-sol", LoadBalanceWeight: 99, MaxConcurrent: 10},
			{ID: "codex", BaseURL: h.httpSrv.URL, Model: "gpt-5.4", LoadBalanceWeight: 1, MaxConcurrent: 10},
		}
		return nil
	}); err != nil {
		t.Fatalf("seed servers: %v", err)
	}
	task := &store.Task{ID: "explicit", Title: "explicit", Status: store.StatusPlan, PreferredServer: "codex"}

	sv, model, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, "")
	if err != nil {
		t.Fatalf("resolve target: %v", err)
	}
	if sv.ID != "codex" || model != "gpt-5.4" {
		t.Fatalf("explicit target = %s/%s, want codex/gpt-5.4", sv.ID, model)
	}
}

func TestResolveServerModelInvalidExplicitServerDoesNotFallBack(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "gpt-5.6-sol", LoadBalanceWeight: 1, MaxConcurrent: 10, IsDefault: true},
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	task := &store.Task{ID: "invalid-explicit", Title: "invalid", Status: store.StatusPlan, PreferredServer: "missing"}

	if _, _, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, ""); err == nil {
		t.Fatal("invalid explicit server must not silently fall back to the default backend")
	}
}

func TestResolveServerModelSkipsFullWeightedBackend(t *testing.T) {
	h := newHarness(t)
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "gpt-5.6-sol", LoadBalanceWeight: 9, MaxConcurrent: 1},
			{ID: "codex", BaseURL: h.httpSrv.URL, Model: "gpt-5.4", LoadBalanceWeight: 1, MaxConcurrent: 10},
		}
		return nil
	}); err != nil {
		t.Fatalf("seed servers: %v", err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{
		{ID: "ding", BaseURL: h.httpSrv.URL},
		{ID: "codex", BaseURL: h.httpSrv.URL},
	})
	busyTask := &store.Task{ID: "busy", Title: "busy", Status: store.StatusExecute}
	if err := h.store.CreateTask(context.Background(), busyTask); err != nil {
		t.Fatal(err)
	}
	if err := h.store.CreateAttempt(context.Background(), &store.Attempt{
		ID: "busy-attempt", TaskID: busyTask.ID, ServerID: "ding", Model: "gpt-5.6-sol", State: store.AttemptRunning,
	}); err != nil {
		t.Fatal(err)
	}
	task := &store.Task{ID: "fallback", Title: "fallback", Status: store.StatusPlan}

	sv, model, err := h.runner.resolveDispatchTarget(context.Background(), h.username, task, "")
	if err != nil {
		t.Fatalf("resolve target: %v", err)
	}
	if sv.ID != "codex" || model != "gpt-5.4" {
		t.Fatalf("fallback target = %s/%s, want codex/gpt-5.4", sv.ID, model)
	}
}
