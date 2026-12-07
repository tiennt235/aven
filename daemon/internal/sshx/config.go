// Package sshx dials SSH hosts the way OpenSSH would for the same user:
// Host/HostName/User/Port/IdentityFile/ProxyJump come from ~/.ssh/config,
// keys from ssh-agent and identity files, and host keys are checked
// against ~/.ssh/known_hosts. It never writes known_hosts: an unknown host
// must be verified once with the user's own `ssh` first.
package sshx

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/kevinburke/ssh_config"
)

// Target is a host to dial, as given by the caller. Empty fields come
// from ~/.ssh/config, then from OpenSSH defaults.
type Target struct {
	// Host alias from ~/.ssh/config, or a hostname. May be user@host.
	Host         string
	User         string
	Port         int
	IdentityFile string
}

// Resolved is a Target with ~/.ssh/config applied.
type Resolved struct {
	Alias         string
	HostName      string
	User          string
	Port          int
	IdentityFiles []string
	// Jump hosts, outermost first ("[user@]host[:port]" each).
	ProxyJump []string
}

// Addr is host:port for net.Dial and known_hosts lookup.
func (r *Resolved) Addr() string {
	return joinHostPort(r.HostName, r.Port)
}

func joinHostPort(host string, port int) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	return host + ":" + strconv.Itoa(port)
}

// Config is the parsed ~/.ssh/config of one directory.
type Config struct {
	dir string
	cfg *ssh_config.Config // nil when the file is missing
}

// LoadConfig reads <sshDir>/config. A missing file is an empty config.
func LoadConfig(sshDir string) (*Config, error) {
	c := &Config{dir: sshDir}
	f, err := os.Open(filepath.Join(sshDir, "config"))
	if errors.Is(err, os.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	c.cfg, err = ssh_config.Decode(f)
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", f.Name(), err)
	}
	return c, nil
}

func (c *Config) get(alias, key string) string {
	if c.cfg == nil {
		return ""
	}
	v, _ := c.cfg.Get(alias, key)
	return v
}

func (c *Config) getAll(alias, key string) []string {
	if c.cfg == nil {
		return nil
	}
	v, _ := c.cfg.GetAll(alias, key)
	return v
}

// Resolve applies the config to t. Fields set on t win.
func (c *Config) Resolve(t Target) (*Resolved, error) {
	alias := strings.TrimSpace(t.Host)
	reqUser := t.User
	if at := strings.LastIndex(alias, "@"); at >= 0 {
		if reqUser == "" {
			reqUser = alias[:at]
		}
		alias = alias[at+1:]
	}
	if alias == "" {
		return nil, errors.New("ssh host is empty")
	}
	r := &Resolved{Alias: alias, HostName: alias, Port: 22}
	if hn := c.get(alias, "HostName"); hn != "" {
		r.HostName = strings.ReplaceAll(hn, "%h", alias)
	}
	r.User = firstNonEmpty(reqUser, c.get(alias, "User"), currentUser())
	if t.Port != 0 {
		r.Port = t.Port
	} else if p := c.get(alias, "Port"); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n <= 0 || n > 65535 {
			return nil, fmt.Errorf("ssh config: bad Port %q for %s", p, alias)
		}
		r.Port = n
	}
	files := c.getAll(alias, "IdentityFile")
	if t.IdentityFile != "" {
		files = []string{t.IdentityFile}
	}
	if len(files) == 0 {
		for _, n := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
			files = append(files, filepath.Join(c.dir, n))
		}
	}
	for _, f := range files {
		r.IdentityFiles = append(r.IdentityFiles, c.expand(f, r))
	}
	if pj := c.get(alias, "ProxyJump"); pj != "" && !strings.EqualFold(pj, "none") {
		for _, hop := range strings.Split(pj, ",") {
			if hop = strings.TrimSpace(hop); hop != "" {
				r.ProxyJump = append(r.ProxyJump, strings.TrimPrefix(hop, "ssh://"))
			}
		}
	}
	return r, nil
}

// expand handles ~ and the common % tokens in IdentityFile.
func (c *Config) expand(path string, r *Resolved) string {
	home := filepath.Dir(c.dir)
	if path == "~" || strings.HasPrefix(path, "~/") {
		path = filepath.Join(home, path[1:])
	}
	path = strings.NewReplacer("%d", home, "%h", r.HostName, "%r", r.User, "%u", currentUser(), "%%", "%").Replace(path)
	if !filepath.IsAbs(path) {
		path = filepath.Join(home, path)
	}
	return path
}

// Host is a concrete Host alias from the config.
type Host struct {
	Alias    string
	HostName string
	User     string
	Port     int
}

// Hosts lists the config's concrete Host aliases (wildcard and negated
// patterns skipped), resolved. Hosts in Include'd files are not listed.
func (c *Config) Hosts() []Host {
	if c.cfg == nil {
		return nil
	}
	var out []Host
	seen := map[string]bool{}
	for _, h := range c.cfg.Hosts {
		for _, p := range h.Patterns {
			s := p.String()
			if s == "" || strings.ContainsAny(s, "*?!") || seen[s] {
				continue
			}
			seen[s] = true
			r, err := c.Resolve(Target{Host: s})
			if err != nil {
				continue
			}
			out = append(out, Host{Alias: s, HostName: r.HostName, User: r.User, Port: r.Port})
		}
	}
	return out
}

func firstNonEmpty(vs ...string) string {
	for _, v := range vs {
		if v != "" {
			return v
		}
	}
	return ""
}

func currentUser() string {
	if u, err := user.Current(); err == nil {
		// Windows gives DOMAIN\user.
		name := u.Username
		if i := strings.LastIndex(name, `\`); i >= 0 {
			name = name[i+1:]
		}
		return name
	}
	return os.Getenv("USER")
}
