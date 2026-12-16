export class ToolRegistry {
    definitions = new Map();
    registerTool(name, config, handler) {
        if (this.definitions.has(name))
            throw new Error(`duplicate tool registration: ${name}`);
        this.definitions.set(name, { name, config, handler });
    }
    get(name) {
        return this.definitions.get(name);
    }
    names() {
        return [...this.definitions.keys()];
    }
    registerInto(server, name) {
        const definition = this.get(name);
        if (!definition)
            throw new Error(`unknown tool: ${name}`);
        server.registerTool(definition.name, definition.config, definition.handler);
    }
}
export function captureTools(register) {
    const registry = new ToolRegistry();
    register(registry);
    return registry;
}
