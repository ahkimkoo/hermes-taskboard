package attempt

import "testing"

func TestWeightedRouterHonorsConfiguredRatio(t *testing.T) {
	router := newWeightedRouter()
	candidates := []weightedCandidate{
		{Key: "ding", Weight: 3},
		{Key: "codex", Weight: 1},
	}

	counts := map[string]int{}
	for i := 0; i < 40; i++ {
		picked, ok := router.pick("admin", candidates)
		if !ok {
			t.Fatal("expected a candidate")
		}
		counts[picked]++
	}

	if counts["ding"] != 30 || counts["codex"] != 10 {
		t.Fatalf("weighted distribution = %#v, want ding=30 codex=10", counts)
	}
}
