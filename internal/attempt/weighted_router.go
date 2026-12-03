package attempt

import "sync"

type weightedCandidate struct {
	Key    string
	Weight int
}

type weightedRouter struct {
	mu      sync.Mutex
	current map[string]map[string]int
}

func newWeightedRouter() *weightedRouter {
	return &weightedRouter{current: map[string]map[string]int{}}
}

// pick implements smooth weighted round-robin. The scope keeps each user's
// distribution independent, while candidate keys let one backend/model pair
// keep its accumulated share across scheduler ticks.
func (r *weightedRouter) pick(scope string, candidates []weightedCandidate) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if len(candidates) == 0 {
		return "", false
	}
	state := r.current[scope]
	if state == nil {
		state = map[string]int{}
		r.current[scope] = state
	}

	total := 0
	bestKey := ""
	bestScore := 0
	for _, candidate := range candidates {
		if candidate.Key == "" || candidate.Weight <= 0 {
			continue
		}
		total += candidate.Weight
		state[candidate.Key] += candidate.Weight
		if bestKey == "" || state[candidate.Key] > bestScore {
			bestKey = candidate.Key
			bestScore = state[candidate.Key]
		}
	}
	if bestKey == "" || total == 0 {
		return "", false
	}
	state[bestKey] -= total
	return bestKey, true
}
