export * as ConfigBrowserV1 from "./browser"

import { Schema } from "effect"
import { PositiveInt } from "../../schema"

export const Browser = Schema.Struct({
  engine: Schema.optional(Schema.Literals(["playwright", "browsermcp"])).annotate({
    description:
      "Backend behind the browser_* tools. 'playwright' (default) runs the headless agent-browser daemon; 'browsermcp' drives the user's own Chrome through the Browser MCP extension",
  }),
  browsermcp: Schema.optional(
    Schema.Struct({
      command: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description:
          "Command that starts the @browsermcp/mcp server on stdio as argv (default: the running runtime plus the @browsermcp/mcp installed under node_modules)",
      }),
      home: Schema.optional(Schema.String).annotate({
        description: "Directory for the Browser MCP daemon state, passed as BROWSER_MCP_HOME (default: ~/.browsermcp)",
      }),
      port: Schema.optional(PositiveInt).annotate({
        description:
          "Daemon port passed as --port; must match the port set in the Browser MCP extension (default: the daemon's 9010-9012 range)",
      }),
      autoInstall: Schema.optional(Schema.Boolean).annotate({
        description:
          "Install the Browser MCP extension into Chrome through its ExtensionInstallForcelist policy when it is missing (default: true). Chrome still needs one Allow click in the extension popup per computer",
      }),
    }),
  ).annotate({
    description: "Browser MCP settings, used when engine is 'browsermcp'",
  }),
}).annotate({ identifier: "BrowserConfig" })
export type Browser = Schema.Schema.Type<typeof Browser>
