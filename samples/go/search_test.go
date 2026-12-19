package dsa

import "testing"

func TestSearch(t *testing.T) {
	if got := search([]int{-1, 0, 3, 5, 9, 12}, 9); got != 4 {
		t.Fatalf("got %d", got)
	}
}

func TestPalindrome(t *testing.T) {
	if !isPalindrome("racecar") {
		t.Fatal("not a palindrome")
	}
}
