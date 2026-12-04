import { type EntityType, EntityTypes } from "./entities";
import { type ToolInfo, ToolInfos } from "./tools";

export type { LevelEntity, EntityType } from "./entities";
export type { ToolHandler, ToolInfo } from "./tools";

/** Every kind of level object, by its JSON `type`. To add one, write an `EntityType` and list it in `EntityTypes`. */
export const EntityRegistry = {
  types: EntityTypes,
  byName: Object.fromEntries(EntityTypes.map((t) => [t.type, t])) as Record<string, EntityType | undefined>,
  editor(type: string) {
    return EntityRegistry.byName[type]?.editor;
  },
};

const toolsByID = new Map(ToolInfos.map((t) => [t.id, t]));

/** Every player tool. To add one, write a `ToolInfo` and list it in `ToolInfos`. */
export const ToolRegistry = {
  all: ToolInfos,
  info(id: string): ToolInfo | undefined {
    return toolsByID.get(id);
  },
};
