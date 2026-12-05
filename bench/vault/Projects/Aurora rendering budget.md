---
tags: [project, optimization]
status: active
---
# Aurora rendering budget
Frame budget at 30 fps on PS5: 33.3 ms. Allocation: GPU base pass 6 ms, shadows (VSM) 4 ms, Lumen 8 ms, translucency and VFX 3 ms, post 2 ms. Foliage uses Nanite since 5.4; grass stays non-Nanite with WPO disabled beyond 30 m.
