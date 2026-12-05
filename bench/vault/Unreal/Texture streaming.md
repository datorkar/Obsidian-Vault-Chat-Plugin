---
tags: [unreal, optimization, textures]
---
# Texture streaming
The texture streaming pool budget (r.Streaming.PoolSize) is 2000 MB on PC and 1200 MB on consoles for our project. When the pool is over budget, textures render blurry. Use the "stat streaming" command to see the current usage. Virtual textures (VT) don't count against this pool.
