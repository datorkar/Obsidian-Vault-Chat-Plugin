---
tags: [unreal, materials]
---
# Material Functions
Reusable node graphs shared between materials. Our library lives in /Game/TechArt/MF/. Naming: MF_ prefix, e.g. MF_TriplanarProjection, MF_DetailNormalBlend.

## MF_TriplanarProjection
Projects a texture from three axes and blends by the world normal. Use for cliffs and rocks where UVs stretch. Expose Sharpness (default 4) and Tiling as inputs.
