class Solution:
    def twoSum(self, numbers: list[int], target: int) -> list[int]:
        left, right = 0, len(numbers) - 1
        while left < right:
            total = numbers[left] + numbers[right]
            if total == target:
                return [left + 1, right + 1]
            if total < target:
                left += 1
            else:
                right -= 1
        return []

    def reverseString(self, s: list[str]) -> None:
        i, j = 0, len(s) - 1
        while i < j:
            s[i], s[j] = s[j], s[i]
            i += 1
            j -= 1


def test_two_sum():
    assert Solution().twoSum([1, 3, 4, 6, 8, 11], 10) == [3, 4]


def test_reverse():
    s = list("hello")
    Solution().reverseString(s)
    assert s == list("olleh")


if __name__ == "__main__":
    test_two_sum()
    test_reverse()
