---
tags: [unreal, vfx, niagara]
---
# Niagara GPU particles
GPU simulation handles hundreds of thousands of particles. Fixed bounds are required for GPU emitters, otherwise particles get culled when the bounds are off screen. Collision on GPU uses the depth buffer or distance fields, not physics.
