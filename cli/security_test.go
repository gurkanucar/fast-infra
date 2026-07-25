package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A panel {name} path wildcard can decode %2F into "/" or "..", so appDir must
// reject any name that isn't a plain app name — otherwise handlers traverse out
// of apps/ (worst case: RemoveAll on an arbitrary directory).
func TestAppDirRejectsTraversal(t *testing.T) {
	cwd, _ := os.Getwd()
	tmp := t.TempDir()
	os.MkdirAll(filepath.Join(tmp, "apps"), 0o755)
	if err := os.Chdir(tmp); err != nil {
		t.Fatal(err)
	}
	defer os.Chdir(cwd)

	for _, bad := range []string{"../../etc", "a/b", "..", ".", "foo/../bar", "UPPER", ""} {
		if _, err := appDir(bad); err == nil {
			t.Errorf("appDir(%q) should be rejected", bad)
		}
	}
	if _, err := appDir("blog"); err != nil {
		t.Errorf("appDir(%q) should be accepted: %v", "blog", err)
	}
}

func TestValidateAppFields(t *testing.T) {
	ok := &App{Domain: "app.example.com", Image: "ghcr.io/you/app", Health: "/health"}
	if err := validateAppFields(ok); err != nil {
		t.Errorf("valid app rejected: %v", err)
	}
	// A backtick in the domain would break out of the Traefik Host(`...`) rule.
	for _, d := range []string{"app.example.com`) || Host(`evil", "a b.com", "x\ny.com", "quote\".com"} {
		if err := validateAppFields(&App{Domain: d, Image: "ghcr.io/you/app"}); err == nil {
			t.Errorf("domain %q should be rejected", d)
		}
	}
	for _, im := range []string{"ghcr.io/you/app`bad", "img with space", "img\nnewline"} {
		if err := validateAppFields(&App{Domain: "ok.com", Image: im}); err == nil {
			t.Errorf("image %q should be rejected", im)
		}
	}
}

// loadApp must clamp values that would break a deploy (replicas<1 drains to zero;
// port 0 / empty health make the probe unreachable).
func TestLoadAppClampsBadValues(t *testing.T) {
	dir := t.TempDir()
	yaml := "name: blog\nimage: ghcr.io/you/blog\ndomain: blog.example.com\nreplicas: 0\nport: 0\nhealth:\n"
	if err := os.WriteFile(filepath.Join(dir, "app.yaml"), []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	app, err := loadApp(dir)
	if err != nil {
		t.Fatal(err)
	}
	if app.Replicas != 1 || app.Port != 8080 || app.Health != "/health" {
		t.Errorf("bad values not clamped: replicas=%d port=%d health=%q", app.Replicas, app.Port, app.Health)
	}
}
