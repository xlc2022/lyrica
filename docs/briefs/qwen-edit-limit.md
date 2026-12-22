# Edit resolution limit for Qwen-Image 2.1

A full photo edit can take about a minute at 4 MP on an RTX 3090.
Let the host manager trade detail for speed for one model copy (principles
1 and 8). Keep the current 4 MP default.

In **Models → Image models**, use the existing number field beside CFG.
Show **Edit resolution limit** only when the host reports that the
workflow uses adaptive edit sizing. Accept whole megapixels from 1 to 4.
Save on blur or Enter. Restore 4 MP with the existing starter reset.

The host applies the limit to unmasked edits from every client, including
Lyrica Local. Keep the 1 MP floor and the 32-pixel grid. Leave generation,
references, masked edits and other models alone. No per-request override
or migration of custom workflows.

Verify the saved setting on the next edit, after a reload, after copying
and after reset. Check invalid values and unsupported workflows. Exercise
the field on desktop and phone.
