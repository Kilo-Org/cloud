package com.kilocode.activeagentsliveupdate

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ActiveAgentsApproveReceiverTest {

  @Test
  fun `locked device drops headless approval without starting service or acquiring wake lock`() {
    var started = false
    var wakeLocked = false

    ActiveAgentsApproveReceiver.dispatch(
      isDeviceLocked = { true },
      startApproveService = { started = true },
      acquireWakeLock = { wakeLocked = true },
    )

    assertFalse(started)
    assertFalse(wakeLocked)
  }

  @Test
  fun `unlocked device starts service before acquiring wake lock`() {
    val events = mutableListOf<String>()

    ActiveAgentsApproveReceiver.dispatch(
      isDeviceLocked = { false },
      startApproveService = { events.add("start") },
      acquireWakeLock = { events.add("wakeLock") },
    )

    assertEquals(listOf("start", "wakeLock"), events)
  }

  @Test
  fun `refused service start skips wake lock and logs refusal`() {
    var wakeLocked = false
    var refused = false

    ActiveAgentsApproveReceiver.dispatch(
      isDeviceLocked = { false },
      startApproveService = { throw IllegalStateException("background start refused") },
      acquireWakeLock = { wakeLocked = true },
      logRefusal = { refused = true },
    )

    assertTrue(refused)
    assertFalse(wakeLocked)
  }
}
