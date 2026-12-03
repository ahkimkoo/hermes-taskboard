package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ahkimkoo/hermes-taskboard/internal/auth"
)

func TestServerAPIStoresBackendModelAndLoadBalanceWeight(t *testing.T) {
	h := newTestServer(t)
	body := []byte(`{
		"id":"codex",
		"name":"OpenAI Codex",
		"base_url":"http://127.0.0.1:8643",
		"model":"openai-codex/gpt-5.4",
		"load_balance_weight":3,
		"max_concurrent":4
	}`)
	req := httptest.NewRequest(http.MethodPost, "/api/servers", bytes.NewReader(body))
	req = req.WithContext(auth.WithUser(req.Context(), h.admin))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create server status=%d body=%s", w.Code, w.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/servers", nil)
	req = req.WithContext(auth.WithUser(req.Context(), h.admin))
	w = httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("list servers status=%d body=%s", w.Code, w.Body.String())
	}
	var got struct {
		Servers []struct {
			ID                string `json:"id"`
			Model             string `json:"model"`
			LoadBalanceWeight int    `json:"load_balance_weight"`
		} `json:"servers"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Servers) != 1 || got.Servers[0].Model != "openai-codex/gpt-5.4" || got.Servers[0].LoadBalanceWeight != 3 {
		t.Fatalf("server DTO = %#v", got.Servers)
	}
}

func TestServerAPIRejectsNonPositiveLoadBalanceWeight(t *testing.T) {
	h := newTestServer(t)
	body := []byte(`{
		"id":"bad",
		"base_url":"http://127.0.0.1:8643",
		"model":"gpt-5.4",
		"load_balance_weight":-1
	}`)
	req := httptest.NewRequest(http.MethodPost, "/api/servers", bytes.NewReader(body))
	req = req.WithContext(auth.WithUser(req.Context(), h.admin))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}
