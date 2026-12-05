---
tags: [unreal, rendering, lighting]
---
# Lumen
Lumen is the dynamic global illumination and reflections system in UE5. It uses software ray tracing against mesh distance fields by default, and hardware ray tracing when enabled in project settings.

## Performance notes
On consoles we target 30 fps with Lumen at High. Emissive materials can light the scene but produce noise; keep emissive areas large and low intensity. The Lumen Scene view mode helps debug missing indirect light.
