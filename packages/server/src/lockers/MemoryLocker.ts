import {ERRORS, type Lock, type Locker, type RequestRelease} from '@tus/utils'

/**
 * MemoryLocker is an implementation of the Locker interface that manages locks in memory.
 * This class is designed for exclusive access control over resources, often used in scenarios like upload management.
 *
 * Key Features:
 * - Ensures exclusive resource access by using a memory-based map to track locks.
 * - Implements timeout for lock acquisition, mitigating deadlock situations.
 * - Facilitates both immediate and graceful release of locks through different mechanisms.
 *
 * Locking Behavior:
 * - When the `lock` method is invoked for an already locked resource, the `cancelReq` callback is called.
 *   This signals to the current lock holder that another process is requesting the lock, encouraging them to release it as soon as possible.
 *   Every waiting `lock` call invokes the callback once per lock holder.
 * - The lock attempt continues until the specified timeout is reached. If the timeout expires and the lock is still not
 *   available, an error is thrown to indicate lock acquisition failure.
 *
 * Lock Acquisition and Release:
 * - The `lock` method implements a wait mechanism, allowing a lock request to either succeed when the lock becomes available,
 *   or fail after the timeout period.
 * - The `unlock` method releases a lock, making the resource available for other requests.
 */

export interface MemoryLockerOptions {
  acquireLockTimeout: number
}

interface LockEntry {
  requestRelease: RequestRelease
  /** Called when this holder releases the lock. */
  waiters: Set<() => void>
}

export class MemoryLocker implements Locker {
  timeout: number
  locks = new Map<string, LockEntry>()

  constructor(options?: MemoryLockerOptions) {
    this.timeout = options?.acquireLockTimeout ?? 1000 * 30
  }

  newLock(id: string) {
    return new MemoryLock(id, this, this.timeout)
  }
}

class MemoryLock implements Lock {
  constructor(
    private id: string,
    private locker: MemoryLocker,
    private timeout: number = 1000 * 30
  ) {}

  async lock(stopSignal: AbortSignal, requestRelease: RequestRelease): Promise<void> {
    // The abort event does not fire anymore if the request was aborted before.
    if (stopSignal.aborted) {
      throw ERRORS.ERR_LOCK_TIMEOUT
    }

    const abortController = new AbortController()
    const onAbort = () => {
      abortController.abort()
    }
    stopSignal.addEventListener('abort', onAbort)

    try {
      const lock = await Promise.race([
        this.waitTimeout(abortController.signal),
        this.acquireLock(this.id, requestRelease, abortController.signal),
      ])

      if (!lock) {
        throw ERRORS.ERR_LOCK_TIMEOUT
      }
    } finally {
      stopSignal.removeEventListener('abort', onAbort)
      abortController.abort()
    }
  }

  protected async acquireLock(
    id: string,
    requestRelease: RequestRelease,
    signal: AbortSignal
  ): Promise<boolean> {
    while (!signal.aborted) {
      const lock = this.locker.locks.get(id)

      if (!lock) {
        this.locker.locks.set(id, {requestRelease, waiters: new Set()})
        return true
      }

      await lock.requestRelease?.()
      // Several waiters can wake up, only the first one finds the lock available.
      await this.waitForRelease(lock, signal)
    }

    return false
  }

  /** Resolves when the holder releases the lock or the signal is aborted. */
  private waitForRelease(lock: LockEntry, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      // The lock may have been released, or the wait aborted, during `requestRelease`.
      if (signal.aborted || this.locker.locks.get(this.id) !== lock) {
        resolve()
        return
      }

      // Waiters that give up are removed, so they don't add up if the holder is stuck.
      const done = () => {
        lock.waiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      lock.waiters.add(done)
      signal.addEventListener('abort', done)
    })
  }

  async unlock(): Promise<void> {
    const lock = this.locker.locks.get(this.id)
    if (!lock) {
      throw new Error('Releasing an unlocked lock!')
    }

    this.locker.locks.delete(this.id)
    for (const wake of lock.waiters) wake()
  }

  protected waitTimeout(signal: AbortSignal) {
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        resolve(false)
      }, this.timeout)

      const abortListener = () => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abortListener)
        resolve(false)
      }
      signal.addEventListener('abort', abortListener)
    })
  }
}
