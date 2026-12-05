---
tags: [reference, materials, textures]
---
# PBR texture checklist
- Albedo: no baked lighting, no AO baked in.
- Roughness: packed in the green channel of the ORM texture (R = AO, G = roughness, B = metallic).
- Normal maps: DirectX (green down) for Unreal. Convert OpenGL normals by flipping green.
- Power-of-two resolutions so mips and streaming work.
