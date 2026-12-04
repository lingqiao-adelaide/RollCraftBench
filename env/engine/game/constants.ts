/** Sizes and settings shared by tools and the scene. */

/** The heavy block. */
export const BlockSize = { width: 110, height: 110 };
export const BlockDensity = 10;

export const TNTSize = { width: 70, height: 90 };

/** The rocket lies along its local x axis, nose towards +x. */
export const RocketSize = { width: 120, height: 40 };

export const ClockRadius = 38;

/** A full-strength push's arrow. */
export const PushMaxArrow = 380;

/** Drawn width of lines. The physics body is thinner, so a line lying on the ground is only a small bump. */
export const LineThickness = 8;
export const LineBodyThickness = 6;
export const LineDensity = 2;
/** Minimum distance between sampled points of a stroke. */
export const LineSampleSpacing = 16;

export const RivetRadius = 12;
/** A line drawn from a rivet has no body this close to it, so lines joined there don't block each other. */
export const RivetClearance = 14;

/** Below this speed (points/s) a body counts as stopped. */
export const RestSpeed = 20;
