---
'@tus/server': patch
---

`MemoryLocker` waits for the lock to be released instead of checking for it on every turn
of the event loop, which kept a CPU core busy. A waiting request now calls the
`requestRelease` callback of the lock holder once instead of repeatedly.
