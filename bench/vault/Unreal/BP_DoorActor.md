---
tags: [unreal, blueprints, gameplay]
---
# BP_DoorActor
Gameplay door used across all levels. Variables: bIsLocked (bool), OpenAngle (float, default 95), KeyItemID (name).
When bIsLocked is true the interact prompt shows "Locked" and the timeline is not played. The door opens away from the player using a dot product with the player's forward vector.
