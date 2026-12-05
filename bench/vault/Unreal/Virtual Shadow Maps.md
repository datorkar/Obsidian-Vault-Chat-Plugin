---
tags: [unreal, rendering, shadows]
---
# Virtual Shadow Maps
Virtual Shadow Maps (VSM) give high-resolution shadows designed to work with [[Nanite]]. Page cache invalidation is the main cost: anything moving with World Position Offset invalidates cached pages every frame. Use r.Shadow.Virtual.Cache.StaticSeparate to keep static geometry cached.
