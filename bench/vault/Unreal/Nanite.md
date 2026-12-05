---
tags: [unreal, rendering]
---
# Nanite
Nanite is Unreal Engine's virtualized geometry system. It streams and renders only the triangle detail that can be perceived, so film-quality source meshes with millions of triangles can be used directly.

## Limitations
- No support for skeletal meshes before 5.5; deforming geometry needs the regular pipeline.
- Translucent and masked materials are expensive with Nanite; prefer opaque.
- World Position Offset on Nanite meshes costs extra and must be enabled per material.

See also [[Virtual Shadow Maps]] and [[Lumen]].
