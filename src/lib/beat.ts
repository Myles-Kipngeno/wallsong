/**
 * Live bass level (0..1), kick flash (0..1), and rotation angle (deg), updated by the frame scheduler.
 * `kicks` counts every kick the native beat detector reports (Depth lands its words on them).
 */
export const beat = { level: 0, flash: 0, angle: 0, kicks: 0 };
