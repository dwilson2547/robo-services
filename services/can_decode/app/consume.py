"""Read the input in batches, publish each output topic's share in one request, then commit.

One request per record was one Iggy round trip per record, too slow for a full-rate
bus. The SDK's consumer cannot do this: `consume_messages` holds the consumer, so an
offset can't be stored while it runs, and without committing it is offered the same
messages again. So, as the archive writer does, the group is asked once where it is
(the first message it offers), reading is by explicit offset, and the group is used
only to store the offset, after everything up to it is published. A crash decodes at
most a batch again and never skips a frame.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

from apache_iggy import PollingStrategy

LOG = logging.getLogger("can-decode")
BATCH = 500
IDLE_S = 0.05
PARTITION = 0


async def _unless_stopped(awaitable, stop: asyncio.Event):
    """The result, or None if `stop` is set first."""
    task, stopped = asyncio.ensure_future(awaitable), asyncio.ensure_future(stop.wait())
    done, _ = await asyncio.wait({task, stopped}, return_when=asyncio.FIRST_COMPLETED)
    stopped.cancel()
    if task in done:
        return task.result()
    task.cancel()
    return None


async def _first_offset(group) -> int | None:
    async for message in group.iter_messages():
        return message.offset()
    return None


async def _sleep(seconds: float, stop: asyncio.Event) -> None:
    try:
        await asyncio.wait_for(stop.wait(), seconds)
    except asyncio.TimeoutError:
        pass


async def consume(
    client,
    group,
    stream: str,
    topic: str,
    handle: Callable[..., Awaitable[tuple[str, object] | None]],
    stop: asyncio.Event,
    on_committed: Callable[[int], None],
) -> None:
    """`handle(message)` returns (output topic, message to send) or None, and never raises."""
    position = await _unless_stopped(_first_offset(group), stop)  # waits while caught up
    if position is None:
        return
    LOG.info("%s: reading from offset %d", topic, position)
    while not stop.is_set():
        try:
            messages = await client.poll_messages(
                stream, topic, PARTITION, PollingStrategy.Offset(position), BATCH, False)
        except Exception:  # the watchdog restarts the pod if this goes on
            LOG.warning("could not read %s", topic, exc_info=True)
            await _sleep(1.0, stop)
            continue
        if not messages:
            await _sleep(IDLE_S, stop)
            continue
        if messages[0].offset() > position:
            LOG.error("offsets %d..%d were deleted before they were read", position, messages[0].offset() - 1)
        outputs: dict[str, list] = {}
        for message in messages:
            out = await handle(message)
            if out:
                outputs.setdefault(out[0], []).append(out[1])
        for out_topic, batch in outputs.items():
            await _retry(f"publish to {out_topic}", lambda: client.send_messages(
                stream=stream, topic=out_topic, partitioning=PARTITION, messages=batch))
        done = messages[-1].offset()
        position = done + 1
        try:
            await asyncio.wait_for(group.store_offset(done, PARTITION), 10)
        except Exception:  # the next batch commits a later offset
            LOG.warning("could not commit offset %d", done, exc_info=True)
        else:
            on_committed(done)


async def _retry(what: str, action: Callable[[], Awaitable[None]]) -> None:
    delay = 1.0
    while True:
        try:
            await action()
            return
        except Exception:  # keep the offset uncommitted until it is published
            LOG.warning("%s failed, retrying in %.0fs", what, delay, exc_info=True)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30.0)
