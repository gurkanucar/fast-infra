package main

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// streamRun re-executes the platform binary with args and streams its combined
// output to the client line by line, so the browser shows deploy progress live.
func streamRun(w http.ResponseWriter, args ...string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	fl, _ := w.(http.Flusher)
	cmd := exec.Command(os.Args[0], args...)
	pr, pw := io.Pipe()
	cmd.Stdout, cmd.Stderr = pw, pw
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(w, "failed to start: %v\n", err)
		return
	}
	errc := make(chan error, 1)
	go func() { errc <- cmd.Wait(); pw.Close() }()
	buf := make([]byte, 512)
	for {
		n, err := pr.Read(buf)
		if n > 0 {
			w.Write(buf[:n])
			if fl != nil {
				fl.Flush()
			}
		}
		if err != nil {
			break
		}
	}
	if err := <-errc; err != nil {
		fmt.Fprintf(w, "\n✖ failed: %v\n", err)
	} else {
		io.WriteString(w, "\n✔ done\n")
	}
	if fl != nil {
		fl.Flush()
	}
}

//go:embed web
var webFS embed.FS

// panelSecret signs session cookies; regenerated each start (restart = re-login).
var panelSecret = randSecret()

func randSecret() []byte {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

// cmdServe starts the web panel. Requires PANEL_PASSWORD and the repo root.
func cmdServe(args []string) error {
	addr := ":8080"
	if len(args) == 1 {
		addr = args[0]
	}
	pw := os.Getenv("PANEL_PASSWORD")
	if pw == "" {
		return fmt.Errorf("PANEL_PASSWORD is not set — refusing to start without a login password")
	}
	if _, err := os.Stat("apps"); err != nil {
		return fmt.Errorf("apps/ not found — run from the fast-infra repo root")
	}

	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServer(http.FS(sub)))
	mux.HandleFunc("POST /api/login", handleLogin(pw))
	mux.HandleFunc("POST /api/logout", handleLogout)
	mux.HandleFunc("GET /api/me", requireAuth(func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]bool{"ok": true}) }))
	mux.HandleFunc("GET /api/apps", requireAuth(handleList))
	mux.HandleFunc("POST /api/apps", requireAuth(handleCreate))
	mux.HandleFunc("GET /api/apps/{name}", requireAuth(handleDetail))
	mux.HandleFunc("PUT /api/apps/{name}/config", requireAuth(handleUpdateConfig))
	mux.HandleFunc("DELETE /api/apps/{name}", requireAuth(handleRemove))
	mux.HandleFunc("POST /api/apps/{name}/deploy", requireAuth(handleDeploy))
	mux.HandleFunc("POST /api/apps/{name}/stop", requireAuth(handleStop))
	mux.HandleFunc("POST /api/apps/{name}/restart", requireAuth(handleRestart))
	mux.HandleFunc("POST /api/apps/{name}/rollback", requireAuth(handleRollback))
	mux.HandleFunc("POST /api/apps/{name}/scale", requireAuth(handleScale))
	mux.HandleFunc("GET /api/apps/{name}/env", requireAuth(handleEnvGet))
	mux.HandleFunc("PUT /api/apps/{name}/env", requireAuth(handleEnvPut))
	mux.HandleFunc("POST /api/apps/{name}/provision", requireAuth(handleProvision))
	mux.HandleFunc("GET /api/services", requireAuth(handleServices))
	mux.HandleFunc("GET /api/github/status", requireAuth(handleGithubStatus))
	mux.HandleFunc("POST /api/github/connect", requireAuth(handleGithubConnect))
	mux.HandleFunc("POST /api/github/poll", requireAuth(handleGithubPoll))
	mux.HandleFunc("POST /api/github/disconnect", requireAuth(handleGithubDisconnect))
	mux.HandleFunc("GET /api/github/repos", requireAuth(handleGithubRepos))
	mux.HandleFunc("POST /api/github/deploy", requireAuth(handleGithubDeploy))
	mux.HandleFunc("GET /api/apps/{name}/deploy-settings", requireAuth(handleDeploySettings))
	mux.HandleFunc("GET /api/apps/{name}/commits", requireAuth(handleAppCommits))
	mux.HandleFunc("GET /api/github/branches", requireAuth(handleGithubBranches))

	fmt.Println("panel listening on", addr)
	return http.ListenAndServe(addr, mux)
}

// --- auth -------------------------------------------------------------------

func signToken(expUnix int64) string {
	msg := strconv.FormatInt(expUnix, 10)
	mac := hmac.New(sha256.New, panelSecret)
	mac.Write([]byte(msg))
	return msg + "." + hex.EncodeToString(mac.Sum(nil))
}

func validToken(tok string) bool {
	msg, sig, ok := strings.Cut(tok, ".")
	if !ok {
		return false
	}
	exp, err := strconv.ParseInt(msg, 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return false
	}
	mac := hmac.New(sha256.New, panelSecret)
	mac.Write([]byte(msg))
	want := hex.EncodeToString(mac.Sum(nil))
	return subtle.ConstantTimeCompare([]byte(sig), []byte(want)) == 1
}

func requireAuth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie("session")
		if err != nil || !validToken(c.Value) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		h(w, r)
	}
}

func handleLogin(password string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Password string `json:"password"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		if subtle.ConstantTimeCompare([]byte(body.Password), []byte(password)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid password"})
			return
		}
		exp := time.Now().Add(12 * time.Hour).Unix()
		secure := r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
		http.SetCookie(w, &http.Cookie{
			Name: "session", Value: signToken(exp), Path: "/",
			HttpOnly: true, Secure: secure, SameSite: http.SameSiteLaxMode,
			Expires: time.Unix(exp, 0),
		})
		writeJSON(w, 200, map[string]bool{"ok": true})
	}
}

func handleLogout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: "session", Value: "", Path: "/", MaxAge: -1})
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// --- app data ---------------------------------------------------------------

type appInfo struct {
	Name     string `json:"name"`
	Image    string `json:"image"`
	Domain   string `json:"domain"`
	Port     int    `json:"port"`
	Health   string `json:"health"`
	Tag      string `json:"tag"`
	Replicas int    `json:"replicas"`
	Running  int    `json:"running"`
	Healthy  int    `json:"healthy"`
	State    string `json:"state"`
}

func appInfoFor(name string) (*appInfo, error) {
	dir, err := appDir(name)
	if err != nil {
		return nil, err
	}
	app, err := loadApp(dir)
	if err != nil {
		return nil, err
	}
	tag := currentTag(dir)
	running, healthy := replicaState(dir, tag, app.Port, app.Health)
	state := "down"
	if running > 0 {
		if state = "up"; healthy < running {
			state = "degraded"
		}
	}
	return &appInfo{app.Name, app.Image, app.Domain, app.Port, app.Health, tag, app.Replicas, running, healthy, state}, nil
}

// handleUpdateConfig edits an app's image/domain/port/health in app.yaml and
// re-renders the compose file. Takes effect on the next deploy.
func handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	app, err := loadApp(dir)
	if err != nil {
		writeErr(w, err)
		return
	}
	var body struct {
		Image  string `json:"image"`
		Domain string `json:"domain"`
		Port   int    `json:"port"`
		Health string `json:"health"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, err)
		return
	}
	if body.Image != "" {
		app.Image = body.Image
	}
	if body.Domain != "" {
		app.Domain = body.Domain
	}
	if body.Port != 0 {
		app.Port = body.Port
	}
	if body.Health != "" {
		app.Health = body.Health
	}
	if err := validateAppFields(app); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	// Render first: only persist app.yaml once the compose file renders cleanly,
	// so a bad value can't leave the two files out of sync.
	if err := app.render(dir); err != nil {
		writeErr(w, err)
		return
	}
	if err := app.save(dir); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func handleList(w http.ResponseWriter, r *http.Request) {
	entries, err := os.ReadDir("apps")
	if err != nil {
		writeErr(w, err)
		return
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	// Each app's state shells out to docker (a `docker compose ps` plus per-replica
	// inspects and an HTTP probe), so gather them concurrently instead of serially
	// — otherwise the list time grows with the app count. Bounded so a large
	// number of apps doesn't fork a swarm of docker processes at once.
	infos := make([]*appInfo, len(names))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int, name string) {
			defer wg.Done()
			defer func() { <-sem }()
			goRecover("appInfoFor", func() {
				if info, err := appInfoFor(name); err == nil {
					infos[i] = info
				}
			})
		}(i, name)
	}
	wg.Wait()
	apps := []appInfo{}
	for _, info := range infos {
		if info != nil {
			apps = append(apps, *info)
		}
	}
	writeJSON(w, 200, apps)
}

func handleDetail(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	// The replica state and the Postgres/Redis checks each shell out to docker;
	// run them concurrently so the detail view loads quickly.
	var (
		info    *appInfo
		infoErr error
		db, rd  bool
		wg      sync.WaitGroup
	)
	wg.Add(3)
	go func() { defer wg.Done(); goRecover("appInfoFor", func() { info, infoErr = appInfoFor(name) }) }()
	go func() { defer wg.Done(); goRecover("pgHasDB", func() { db = pgHasDB(name) }) }()
	go func() { defer wg.Done(); goRecover("redisHasUser", func() { rd = redisHasUser(name) }) }()
	wg.Wait()
	if infoErr != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": infoErr.Error()})
		return
	}
	hist, _ := readHistory(filepath.Join("apps", name))
	writeJSON(w, 200, map[string]any{"app": info, "history": hist, "db": db, "redis": rd})
}

// pgHasDB reports whether a Postgres database named after the app exists.
func pgHasDB(name string) bool {
	if !nameRe.MatchString(name) {
		return false
	}
	out, err := dockerOut("exec", pgContainer, "psql", "-U", "postgres", "-tAc",
		"SELECT 1 FROM pg_database WHERE datname='"+name+"'")
	return err == nil && strings.TrimSpace(out) == "1"
}

// redisHasUser reports whether a scoped Redis ACL user for the app exists.
func redisHasUser(name string) bool {
	if !nameRe.MatchString(name) {
		return false
	}
	out, err := dockerOut("exec", redisContainer, "redis-cli", "ACL", "GETUSER", name)
	return err == nil && strings.TrimSpace(out) != ""
}

func handleProvision(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	if _, err := os.Stat(dir); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": name + " does not exist"})
		return
	}
	var body struct {
		DB    bool `json:"db"`
		Redis bool `json:"redis"`
	}
	json.NewDecoder(r.Body).Decode(&body)
	warnings := []string{}
	if body.DB {
		if pw, err := provisionPostgres(name); err != nil {
			warnings = append(warnings, "Postgres: "+err.Error())
		} else if err := envSet(dir, name, []string{"DATABASE_URL=postgres://" + name + ":" + pw + "@postgres:5432/" + name}); err != nil {
			warnings = append(warnings, "env update: "+err.Error())
		}
	}
	if body.Redis {
		if pw, err := provisionRedis(name); err != nil {
			warnings = append(warnings, "Redis: "+err.Error())
		} else if err := envSet(dir, name, []string{"REDIS_URL=redis://" + name + ":" + pw + "@redis:6379"}); err != nil {
			warnings = append(warnings, "env update: "+err.Error())
		}
	}
	writeJSON(w, 200, map[string]any{"warnings": warnings})
}

func handleStop(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	if _, err := os.Stat(filepath.Join(dir, "docker-compose.yml")); err == nil {
		if err := dc(dir, currentTag(dir), "down"); err != nil {
			writeErr(w, err)
			return
		}
	}
	writeJSON(w, 200, map[string]bool{"stopped": true})
}

// handleRestart recreates the app's containers at the current tag so they pick
// up .env changes (and starts the app if it was stopped) — a rolling swap, so no
// downtime. The name is validated by the restart command's own appDir call.
func handleRestart(w http.ResponseWriter, r *http.Request) {
	streamRun(w, "restart", r.PathValue("name"))
}

type serviceLink struct {
	Name    string `json:"name"`
	URL     string `json:"url"`
	Desc    string `json:"desc"`
	Running bool   `json:"running"`
	User    string `json:"user"`
	Pass    string `json:"pass"`
}

// infraEnv parses infra/.env (bind-mounted into the panel) into a map so the
// panel can surface the generated service credentials.
func infraEnv() map[string]string {
	m := map[string]string{}
	f, err := os.Open(filepath.Join("infra", ".env"))
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			m[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return m
}

func handleServices(w http.ResponseWriter, r *http.Request) {
	base := os.Getenv("BASE_DOMAIN")
	e := infraEnv()
	list := []serviceLink{
		{"Adminer", "https://db." + base, "Postgres database UI (server: postgres)", containerUp("fast-infra-adminer-1"), "postgres", e["PG_PASSWORD"]},
		{"OpenObserve", "https://logs." + base, "Logs, traces & metrics", containerUp("fast-infra-openobserve-1"), e["ACME_EMAIL"], e["OO_PASSWORD"]},
		{"Dozzle", "https://tail." + base, "Live container logs", containerUp("fast-infra-dozzle-1"), "admin", e["DOZZLE_PASSWORD"]},
		{"RabbitMQ", "https://mq." + base, "Message broker (optional)", containerUp("fast-infra-rabbitmq-1"), "platform", e["RABBITMQ_PASSWORD"]},
	}
	writeJSON(w, 200, map[string]any{"baseDomain": base, "services": list})
}

// containerUp reports whether a container of the given name is running.
func containerUp(name string) bool {
	out, err := dockerOut("ps", "--filter", "name="+name, "--filter", "status=running", "--format", "{{.Names}}")
	return err == nil && strings.TrimSpace(out) != ""
}

func handleCreate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name           string `json:"name"`
		Image          string `json:"image"`
		Domain         string `json:"domain"`
		Port           int    `json:"port"`
		Health         string `json:"health"`
		ProvisionDB    bool   `json:"provisionDB"`
		ProvisionRedis bool   `json:"provisionRedis"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, err)
		return
	}
	app := &App{Name: body.Name, Image: body.Image, Domain: body.Domain, Port: body.Port, Health: body.Health}
	outcome, err := createApp(app, body.ProvisionDB, body.ProvisionRedis)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, outcome)
}

func handleDeploy(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		Tag string `json:"tag"`
	}
	json.NewDecoder(r.Body).Decode(&body)
	tag := strings.TrimSpace(body.Tag)
	if tag == "" {
		// Empty means "the latest build" — resolve the newest GHCR tag so it
		// works for repos that only push SHA tags (no :latest). Fall back to latest.
		tag = "latest"
		if dir, err := appDir(name); err == nil {
			if app, err := loadApp(dir); err == nil {
				if t, ok := ghLatestImageTag(app.Image); ok {
					tag = t
				}
			}
		}
	}
	streamRun(w, "deploy", name, tag)
}

func handleRollback(w http.ResponseWriter, r *http.Request) {
	streamRun(w, "rollback", r.PathValue("name"))
}

func handleScale(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var body struct {
		Replicas int `json:"replicas"`
	}
	json.NewDecoder(r.Body).Decode(&body)
	if body.Replicas < 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "replicas must be >= 1"})
		return
	}
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	app, err := loadApp(dir)
	if err != nil {
		writeErr(w, err)
		return
	}
	app.Replicas = body.Replicas
	if err := app.save(dir); err != nil {
		writeErr(w, err)
		return
	}
	tag := currentTag(dir)
	if err := dc(dir, tag, "up", "-d", "--no-recreate", "--scale", "app="+strconv.Itoa(body.Replicas)); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]int{"replicas": body.Replicas})
}

func handleEnvGet(w http.ResponseWriter, r *http.Request) {
	dir, err := appDir(r.PathValue("name"))
	if err != nil {
		writeErr(w, err)
		return
	}
	lines, err := readEnvLines(dir)
	if err != nil {
		writeErr(w, err)
		return
	}
	type kv struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	}
	out := []kv{}
	for _, line := range lines {
		if k, ok := envKey(line); ok {
			_, v, _ := strings.Cut(strings.TrimSpace(line), "=")
			out = append(out, kv{k, v})
		}
	}
	writeJSON(w, 200, out)
}

func handleEnvPut(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	var body struct {
		Set   map[string]string `json:"set"`
		Unset []string          `json:"unset"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, err)
		return
	}
	if len(body.Set) > 0 {
		pairs := make([]string, 0, len(body.Set))
		for k, v := range body.Set {
			pairs = append(pairs, k+"="+v)
		}
		if err := envSet(dir, name, pairs); err != nil {
			writeErr(w, err)
			return
		}
	}
	if len(body.Unset) > 0 {
		if err := envUnset(dir, name, body.Unset); err != nil {
			writeErr(w, err)
			return
		}
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func handleRemove(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	dir, err := appDir(name)
	if err != nil {
		writeErr(w, err)
		return
	}
	if _, err := os.Stat(dir); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": name + " does not exist"})
		return
	}
	keepFiles := r.URL.Query().Get("keepFiles") == "true"
	if _, err := os.Stat(filepath.Join(dir, "docker-compose.yml")); err == nil {
		dc(dir, currentTag(dir), "down") // best-effort
	}
	if keepFiles {
		writeJSON(w, 200, map[string]bool{"stopped": true})
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"removed": true})
}

// --- helpers ----------------------------------------------------------------

// goRecover runs fn, containing any panic so a background goroutine started by a
// handler can't crash the whole panel (net/http only recovers the per-request
// goroutine, not ones the handler spawns).
func goRecover(label string, fn func()) {
	defer func() {
		if p := recover(); p != nil {
			fmt.Fprintf(os.Stderr, "%s panicked: %v\n", label, p)
		}
	}()
	fn()
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
}
