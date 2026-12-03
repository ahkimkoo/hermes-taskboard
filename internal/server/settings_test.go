package server

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/ahkimkoo/hermes-taskboard/internal/auth"
	"github.com/ahkimkoo/hermes-taskboard/internal/board"
	"github.com/ahkimkoo/hermes-taskboard/internal/config"
	"github.com/ahkimkoo/hermes-taskboard/internal/hermes"
	"github.com/ahkimkoo/hermes-taskboard/internal/sse"
	"github.com/ahkimkoo/hermes-taskboard/internal/store"
	"github.com/ahkimkoo/hermes-taskboard/internal/store/fsstore"
	"github.com/ahkimkoo/hermes-taskboard/internal/userdir"
	"github.com/ahkimkoo/hermes-taskboard/internal/webfs"
)

type serverHarness struct {
	srv      *Server
	cfg      *config.Store
	users    *userdir.Manager
	admin    *userdir.UserConfig
	regular  *userdir.UserConfig
	eventsCh <-chan sse.Event
}

func newTestServer(t *testing.T) *serverHarness {
	t.Helper()
	dir := t.TempDir()

	cfg, err := config.NewStore(filepath.Join(dir, "config.yaml"), filepath.Join(dir, "secret.key"))
	if err != nil {
		t.Fatalf("config: %v", err)
	}

	users := userdir.New(dir, cfg.Secret())
	adminUser := &userdir.UserConfig{
		Username:     "admin",
		PasswordHash: "x",
		IsAdmin:      true,
	}
	if err := users.Create(adminUser); err != nil {
		t.Fatalf("create admin: %v", err)
	}
	regularUser := &userdir.UserConfig{
		Username:     "regular",
		PasswordHash: "x",
		IsAdmin:      false,
	}
	if err := users.Create(regularUser); err != nil {
		t.Fatalf("create regular user: %v", err)
	}

	stores := store.NewManager(dir)
	t.Cleanup(func() { stores.Close() })
	if _, err := stores.Get("admin"); err != nil {
		t.Fatalf("open admin store: %v", err)
	}
	if _, err := stores.Get("regular"); err != nil {
		t.Fatalf("open regular store: %v", err)
	}

	fsMgr := fsstore.NewManager(dir)
	pool := hermes.NewPool()
	hub := sse.NewHub()
	boardSvc := board.New(hub)
	authSvc := auth.New(cfg, users)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	srv := New(cfg, stores, fsMgr, users, pool, func() {}, hub, boardSvc, nil, authSvc, logger, webfs.FS, dir)

	eventsCh, cancel := hub.Subscribe("board")
	t.Cleanup(cancel)

	return &serverHarness{
		srv:      srv,
		cfg:      cfg,
		users:    users,
		admin:    adminUser,
		regular:  regularUser,
		eventsCh: eventsCh,
	}
}

func TestUploadTypeAllowlistRejectsUnsupportedImages(t *testing.T) {
	for _, tc := range []struct {
		contentType string
		filename    string
		want        bool
	}{
		{"image/png", "x.png", true},
		{"image/jpeg", "x.jpg", true},
		{"image/bmp", "x.bmp", true},
		{"image/svg+xml", "x.svg", false},
		{"image/tiff", "x.tiff", false},
	} {
		if got := uploadTypeAllowed(tc.contentType, tc.filename); got != tc.want {
			t.Errorf("uploadTypeAllowed(%q, %q)=%v, want %v", tc.contentType, tc.filename, got, tc.want)
		}
	}
}

func TestGetSettingsUnauthenticated(t *testing.T) {
	h := newTestServer(t)

	req := httptest.NewRequest("GET", "/api/settings", nil)
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthorized, got %d (body: %s)", w.Code, w.Body.String())
	}
}

func TestGetSettingsRegularUserWithOSS(t *testing.T) {
	h := newTestServer(t)

	// Configure OSS
	err := h.cfg.Mutate(func(c *config.Config) error {
		c.OSS.Enabled = true
		c.OSS.Endpoint = "oss-cn-hangzhou.aliyuncs.com"
		c.OSS.Bucket = "secret-bucket"
		c.OSS.AccessKeyID = "LTAI5tAdminKeyID"
		c.OSS.AccessKeySecret = "SecretKeyVal"
		return nil
	})
	if err != nil {
		t.Fatalf("mutate config: %v", err)
	}

	req := httptest.NewRequest("GET", "/api/settings", nil)
	req = req.WithContext(auth.WithUser(req.Context(), h.regular))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for regular user, got %d (body: %s)", w.Code, w.Body.String())
	}

	var res map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal json: %v", err)
	}

	// Should report upload_enabled == true
	if uploadEnabled, ok := res["upload_enabled"].(bool); !ok || !uploadEnabled {
		t.Errorf("expected upload_enabled: true, got %#v", res["upload_enabled"])
	}
	// Should report oss.enabled == true and oss_has_secret == true
	ossMap, ok := res["oss"].(map[string]any)
	if !ok || ossMap["enabled"] != true {
		t.Errorf("expected oss.enabled: true, got %#v", res["oss"])
	}
	if hasSecret, ok := res["oss_has_secret"].(bool); !ok || !hasSecret {
		t.Errorf("expected oss_has_secret: true, got %#v", res["oss_has_secret"])
	}

	// MUST NOT leak sensitive admin settings or OSS credentials to non-admin
	if _, ok := res["scheduler"]; ok {
		t.Errorf("regular user should not receive scheduler config")
	}
	if _, ok := res["archive"]; ok {
		t.Errorf("regular user should not receive archive config")
	}
	if _, ok := res["server"]; ok {
		t.Errorf("regular user should not receive server config")
	}
	if keyID, ok := ossMap["access_key_id"]; ok && keyID != nil && keyID != "" {
		t.Errorf("regular user should not receive oss access_key_id, got %v", keyID)
	}
	if bucket, ok := ossMap["bucket"]; ok && bucket != nil && bucket != "" {
		t.Errorf("regular user should not receive oss bucket, got %v", bucket)
	}
}

func TestGetSettingsRegularUserWithoutOSS(t *testing.T) {
	h := newTestServer(t)

	// Local uploads remain available when OSS is disabled.
	err := h.cfg.Mutate(func(c *config.Config) error {
		c.OSS.Enabled = false
		return nil
	})
	if err != nil {
		t.Fatalf("mutate config: %v", err)
	}

	req := httptest.NewRequest("GET", "/api/settings", nil)
	req = req.WithContext(auth.WithUser(req.Context(), h.regular))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for regular user, got %d", w.Code)
	}

	var res map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal json: %v", err)
	}

	if uploadEnabled, ok := res["upload_enabled"].(bool); !ok || !uploadEnabled {
		t.Errorf("expected local upload_enabled: true without OSS, got %#v", res["upload_enabled"])
	}
	if storage, _ := res["upload_storage"].(string); storage != "local" {
		t.Errorf("expected upload_storage local, got %#v", res["upload_storage"])
	}
	ossMap, _ := res["oss"].(map[string]any)
	if ossMap["enabled"] == true {
		t.Errorf("expected oss.enabled: false")
	}
}

func TestPutSettingsForbiddenForRegularUser(t *testing.T) {
	h := newTestServer(t)

	body := []byte(`{"oss":{"enabled":false}}`)
	req := httptest.NewRequest("PUT", "/api/settings", bytes.NewReader(body))
	req = req.WithContext(auth.WithUser(req.Context(), h.regular))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 forbidden for regular user PUT, got %d (body: %s)", w.Code, w.Body.String())
	}
}

func TestGetAndPutSettingsAdmin(t *testing.T) {
	h := newTestServer(t)

	// GET as admin
	req := httptest.NewRequest("GET", "/api/settings", nil)
	req = req.WithContext(auth.WithUser(req.Context(), h.admin))
	w := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for admin, got %d", w.Code)
	}

	var res map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal json: %v", err)
	}
	if _, ok := res["scheduler"]; !ok {
		t.Errorf("admin should receive scheduler config")
	}

	// PUT as admin enables OSS and emits SSE event
	putBody := []byte(`{
		"oss": {
			"enabled": true,
			"endpoint": "oss-cn-hangzhou.aliyuncs.com",
			"bucket": "my-bucket",
			"access_key_id": "LTAI_MY_KEY",
			"access_key_secret": "my-secret-key"
		}
	}`)
	putReq := httptest.NewRequest("PUT", "/api/settings", bytes.NewReader(putBody))
	putReq = putReq.WithContext(auth.WithUser(putReq.Context(), h.admin))
	putW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(putW, putReq)

	if putW.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for admin PUT, got %d (body: %s)", putW.Code, putW.Body.String())
	}

	// Check event was published
	select {
	case evt := <-h.eventsCh:
		if evt.Event != "settings_updated" {
			t.Errorf("expected settings_updated event, got %q", evt.Event)
		}
	default:
		t.Errorf("expected settings_updated SSE event to be emitted")
	}

	// Now regular user checks GET /api/settings again: should see upload_enabled = true!
	regReq := httptest.NewRequest("GET", "/api/settings", nil)
	regReq = regReq.WithContext(auth.WithUser(regReq.Context(), h.regular))
	regW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(regW, regReq)

	if regW.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for regular user after admin update, got %d", regW.Code)
	}
	var regRes map[string]any
	if err := json.Unmarshal(regW.Body.Bytes(), &regRes); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if uploadEnabled, ok := regRes["upload_enabled"].(bool); !ok || !uploadEnabled {
		t.Errorf("regular user should now see upload_enabled: true, got %#v", regRes)
	}
}

func TestUploadAuthAndLocalFallback(t *testing.T) {
	h := newTestServer(t)

	// Unauthenticated request to /api/uploads: 401.
	unauthReq := httptest.NewRequest("POST", "/api/uploads", nil)
	unauthW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(unauthW, unauthReq)
	if unauthW.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated upload, got %d", unauthW.Code)
	}

	// Authenticated users can upload locally when OSS is disabled.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("file", "pixel.png")
	if err != nil {
		t.Fatalf("create multipart: %v", err)
	}
	png := []byte("\x89PNG\r\n\x1a\nlocal-image")
	if _, err := part.Write(png); err != nil {
		t.Fatalf("write multipart: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}

	regReq := httptest.NewRequest("POST", "/api/uploads", &body)
	regReq.Header.Set("Content-Type", mw.FormDataContentType())
	regReq = regReq.WithContext(auth.WithUser(regReq.Context(), h.regular))
	regW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(regW, regReq)
	if regW.Code != http.StatusOK {
		t.Fatalf("expected 200 local upload without OSS, got %d: %s", regW.Code, regW.Body.String())
	}
	var res map[string]any
	if err := json.Unmarshal(regW.Body.Bytes(), &res); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if res["storage"] != "local" {
		t.Fatalf("expected local storage, got %#v", res)
	}
	if _, err := os.Stat(filepath.Join(h.srv.DataDir, h.regular.Username, "uploads")); err != nil {
		t.Fatalf("expected per-user local upload directory: %v", err)
	}
	if _, err := os.Stat(filepath.Join(h.srv.DataDir, "uploads")); !os.IsNotExist(err) {
		t.Fatalf("upload must not be stored in shared top-level directory, err=%v", err)
	}
	urlPath, _ := res["url"].(string)
	if urlPath == "" {
		t.Fatalf("missing uploaded URL: %#v", res)
	}

	getReq := httptest.NewRequest("GET", urlPath, nil)
	getReq = getReq.WithContext(auth.WithUser(getReq.Context(), h.regular))
	getW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(getW, getReq)
	if getW.Code != http.StatusOK || !bytes.Equal(getW.Body.Bytes(), png) {
		t.Fatalf("local upload was not retrievable: status=%d body=%q", getW.Code, getW.Body.Bytes())
	}
	if got := getW.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("authenticated upload must not be publicly cached, got %q", got)
	}

	// The same relative URL resolves inside the authenticated user's storage;
	// another user must not be able to read the uploader's file.
	otherReq := httptest.NewRequest("GET", urlPath, nil)
	otherReq = otherReq.WithContext(auth.WithUser(otherReq.Context(), h.admin))
	otherW := httptest.NewRecorder()
	h.srv.Handler().ServeHTTP(otherW, otherReq)
	if otherW.Code != http.StatusNotFound {
		t.Fatalf("cross-user upload access must return 404, got %d", otherW.Code)
	}
}
