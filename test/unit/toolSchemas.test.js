const fs = require("fs");
const path = require("path");
const { TOOLS } = require("../../utils/openai-tools");

const SCHEMA_DIR = path.join(__dirname, "../../schemas/tools");
const withSchema = TOOLS.map(t => t.function).filter(f => fs.existsSync(path.join(SCHEMA_DIR, `${f.name}.json`)));

describe("tool schemas", () => {
  test.each(withSchema.map(f => [f.name, f.parameters]))("%s declares the same arguments to the model and the validator", (name, declared) => {
    const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, `${name}.json`), "utf8"));
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(Object.keys(declared.properties ?? {}).sort());
    expect([...(schema.required ?? [])].sort()).toEqual([...(declared.required ?? [])].sort());
  });
});
