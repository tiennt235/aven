package main

// closeInheritedFDs: Windows handles are not inherited unless marked so.
func closeInheritedFDs([]int) {}
