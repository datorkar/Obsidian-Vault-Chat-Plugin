---
tags: [unreal, optimization, shaders]
---
# Shader compilation stutter
Hitches the first time a material is seen come from PSO compilation. Fix: PSO caching. Record a PSO cache with -logPSO during a playthrough, then bundle the stable cache (.spk) with the build. Since 5.2 there is also PSO precaching which compiles likely PSOs at load time.
