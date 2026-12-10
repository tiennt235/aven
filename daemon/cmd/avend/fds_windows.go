package main

// closeInheritedFDs: Windows handles are not inherited unless marked so,
// and there is no hand-off.
func closeInheritedFDs([]int) map[int]bool { return nil }
