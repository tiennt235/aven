package agentcli

import "time"

// SetHostOS makes upgrade believe it runs on goos, until the test ends.
func SetHostOS(goos string) (restore func()) {
	old := hostOS
	hostOS = goos
	return func() { hostOS = old }
}

// SetUpgradeWait shortens how long upgrade waits for the new build.
func SetUpgradeWait(d time.Duration) (restore func()) {
	old := upgradeWait
	upgradeWait = d
	return func() { upgradeWait = old }
}
