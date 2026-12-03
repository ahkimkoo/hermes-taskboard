package attempt

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/ahkimkoo/hermes-taskboard/internal/hermes"
	"github.com/ahkimkoo/hermes-taskboard/internal/store"
	"github.com/ahkimkoo/hermes-taskboard/internal/userdir"
)

func TestConcurrentWeightedStartsAllReachTerminalState(t *testing.T) {
	h := newHarness(t)
	h.fake.setMode("complete")
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "ding", LoadBalanceWeight: 3, MaxConcurrent: 10},
			{ID: "codex", BaseURL: h.httpSrv.URL, Model: "codex", LoadBalanceWeight: 1, MaxConcurrent: 10},
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{
		{ID: "ding", BaseURL: h.httpSrv.URL},
		{ID: "codex", BaseURL: h.httpSrv.URL},
	})

	const n = 8
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("terminal-%02d", i)
		if err := h.store.CreateTask(context.Background(), &store.Task{ID: id, Title: "terminal", Status: store.StatusPlan}); err != nil {
			t.Fatal(err)
		}
		if _, err := h.runner.Start(context.Background(), h.username, id, ""); err != nil {
			t.Fatalf("start %s: %v", id, err)
		}
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		completed := 0
		for i := 0; i < n; i++ {
			id := fmt.Sprintf("terminal-%02d", i)
			attempts, _, err := h.store.ListAttemptsForTask(context.Background(), id, 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			if len(attempts) == 1 && attempts[0].State == store.AttemptCompleted {
				completed++
			}
		}
		h.runner.mu.Lock()
		active := len(h.runner.active)
		h.runner.mu.Unlock()
		if completed == n && active == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("not all %d concurrent starts reached completed", n)
}

func TestConcurrentWeightedStartNeverExceedsServerCapacity(t *testing.T) {
	h := newHarness(t)
	h.fake.setMode("cancel")
	if err := h.runner.Users.Mutate(h.username, func(u *userdir.UserConfig) error {
		u.HermesServers = []userdir.HermesServer{
			{ID: "ding", BaseURL: h.httpSrv.URL, Model: "gpt-5.6-sol", LoadBalanceWeight: 1, MaxConcurrent: 1},
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h.runner.Pool.Reload([]hermes.PoolEntry{{ID: "ding", BaseURL: h.httpSrv.URL}})

	const n = 12
	taskIDs := make([]string, n)
	for i := range taskIDs {
		taskIDs[i] = fmt.Sprintf("race-%02d", i)
		if err := h.store.CreateTask(context.Background(), &store.Task{ID: taskIDs[i], Title: "race", Status: store.StatusPlan}); err != nil {
			t.Fatal(err)
		}
	}

	start := make(chan struct{})
	var wg sync.WaitGroup
	var success int
	var startedAttempt string
	var mu sync.Mutex
	for _, taskID := range taskIDs {
		wg.Add(1)
		go func(taskID string) {
			defer wg.Done()
			<-start
			if att, err := h.runner.Start(context.Background(), h.username, taskID, ""); err == nil {
				mu.Lock()
				success++
				startedAttempt = att.ID
				mu.Unlock()
			}
		}(taskID)
	}
	close(start)
	wg.Wait()

	if success != 1 {
		t.Fatalf("started %d concurrent attempts for capacity 1, want exactly 1", success)
	}
	if startedAttempt != "" {
		if err := h.runner.Cancel(context.Background(), h.username, startedAttempt); err != nil {
			t.Fatalf("cancel started attempt: %v", err)
		}
	}
}
