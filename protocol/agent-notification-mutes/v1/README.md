# Shared mutes of notifications, version 1

A person can mute one notification on a computer with an EgressView Agent, and
one Slack message on the Hub. When they turn sharing on in the Agent, both are
the same mute: made or taken back on one side, it follows on the other.
Turned off, each side forgets what came from the other, so what was held back
is told again.

The JSON files are the contract. The Hub and both Agents are tested against
them; every value in them is made up. Compare them with line ends normalized.

| File | What it pins |
|---|---|
| `golden.json` | The capability, the ingest reply, requests and answers |
| `subjects-golden.json` | Which subjects are the same, and which are not shared |
| `merge-golden.json` | `requests`, `numbers`: the order of requests. `hub`: what the Hub makes of one change. `agent`: what an Agent makes of an answer |

## Exchange

1. An Agent uses this only when `GET /api/agent/capabilities` says
   `notificationMutes: true`. One `PUT` carries at most
   `maxNotificationMuteChanges` changes.
2. `PUT /api/agent/notification-mutes` sends only the changes not settled yet.
   When sharing is first turned on, that is every active mute with
   `baseRevision: 0`.
3. The answer has everything the Hub holds for this Agent, removals included,
   and a result for each change.
4. A change on the Hub changes `notificationMutesVersion` in the ingest reply;
   the Agent then asks `GET /api/agent/notification-mutes`, which answers the
   same without `results`.
5. `sharing: false` deletes what the Hub holds for the Agent. The Agent deletes
   the mutes that came from the Hub.

## Subjects

There is no id for a subject: the two sides compare the subject itself.

- Text is put in NFC, and spaces, tabs, CR and LF around it are removed; only
  ASCII letters are lowercased. Dots at the end of a destination are dropped.
  Ports are sorted, without repeats. Other letters are left alone because
  Swift, .NET and JavaScript fold them differently, and a mismatch would leave
  one side muted.
- Not shared: an application that is unknown or known only as `pid-N`, text
  with an unpaired surrogate, names over 255 UTF-16 code units, ports outside
  1 to 65535, and kinds only one product can mute.
- `destination` is the name the Agent saw. The Hub looks in that Agent's own
  records for the application and name of a connection, and never compares its
  own name for an address.
- `device` is the address the Agent reported, returned unchanged.
- `changeId` names one act of muting or taking back, not a subject.

## Order

- **`requestNumber`** only grows: the greater of the last one plus 1 and the
  time in ms, saved before the request is sent. The Hub takes nothing from a
  request whose number is not above the last, and answers 409 with
  `stale: true` and `lastRequestNumber`. The number is kept when sharing ends
  and deleted with the Agent's enrollment. The check and the changes are saved
  in one transaction.
- **`revision`** is given by the Hub on every change and only grows: the greater
  of the last one plus 1 and the time in ms, so restoring an old database never
  brings back a lower one. Gaps are normal.
- **The Hub decides** in this order. The same `changeId` again is
  `alreadyTaken`. A change made knowing the Hub's latest (`baseRevision` equals
  its revision), or after another from the same Agent, is taken whatever the
  clocks say. Otherwise the later one wins, after a difference of over 60
  seconds between `sentAt` and the time of arrival is corrected. At the same
  moment a removal wins.
- A mute never has longer left than was chosen, counted from its arrival.
- `rejected` comes with `invalidSubject`, `expired`, `tooLong` (over 30 days) or
  `full` (50 active from this Agent, or 400 entries in all).

## What an Agent does with an answer

One request at a time; an answer is dealt with before the next is sent.

1. Let go of mutes that ended and removals 30 days old. The Hub keeps removals
   31 days, so the Agent is always first.
2. Go through `results`, settling only the change with the same `changeId`. A
   rejected one stays on the computer alone and is not sent again. When an
   earlier change of its own was taken, a waiting change gets the new revision
   as its `baseRevision`.
3. Take in `entries`, except for a subject with a change still waiting. Times
   are put in the computer's clock.
4. When the Hub's revision is lower than the one known, or one made here is
   missing, the Hub went back to an older state: send again from
   `baseRevision: 0`, removals of the last 30 days too, with the original
   `changeId` and times. One made on the Hub that is missing is over.
5. When the answer says `sharing: false` although sharing is on, forget all
   revisions and send as in 4.

An Agent counts mutes from the Hub apart from its own, up to 50 each.

## Known limit

A request given up on that is still on its way, together with an Agent that
lost its saved number and a clock set back, can let an older change win. No
mute lasts over 30 days even then.
