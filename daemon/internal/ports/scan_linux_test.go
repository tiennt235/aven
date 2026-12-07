package ports

import "testing"

func TestParseHexAddr(t *testing.T) {
	for in, want := range map[string]struct {
		addr string
		port uint32
	}{
		"0100007F:1F90":                         {"127.0.0.1", 8080},
		"00000000:0016":                         {"0.0.0.0", 22},
		"00000000000000000000000000000000:0BB8": {"::", 3000},
		"00000000000000000000000001000000:0050": {"::1", 80},
		"0000000000000000FFFF00000100007F:1F40": {"127.0.0.1", 8000},
	} {
		addr, port, err := parseHexAddr(in)
		if err != nil || addr != want.addr || port != want.port {
			t.Errorf("parseHexAddr(%q) = %q, %d, %v; want %v", in, addr, port, err, want)
		}
	}
	if _, _, err := parseHexAddr("zz:1"); err == nil {
		t.Error("bad input accepted")
	}
}
