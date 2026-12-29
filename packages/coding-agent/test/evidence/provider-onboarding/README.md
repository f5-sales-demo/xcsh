# Provider setup evidence

These captures drive the deployed `/model` controller with a synthetic catalog
and a synthetic ChatGPT device prompt. The 76-column captures use the dark
Unicode theme.

| Screen | Image | Text |
| --- | --- | --- |
| Add Model Provider | [PNG](add-provider.png) | [Text](add-provider.txt) |
| Model providers panel | [PNG](connected-providers.png) | [Text](connected-providers.txt) |
| LiteLLM model families | [PNG](model-families.png) | [Text](model-families.txt) |
| Remove connection confirmation | [PNG](remove-connection.png) | [Text](remove-connection.txt) |
| ChatGPT device sign-in | [PNG](chatgpt-device-sign-in.png) | [Text](chatgpt-device-sign-in.txt) |

Run the fixture capture from the repository root with an output directory
you own.

```sh
COLORTERM=truecolor bun packages/coding-agent/scripts/capture-provider-selectors.ts /path/to/output
```

The capture and layout matrix covers 36, 76, and 120 columns with both themes
and symbol presets. The installed startup matrix also exercises setup and
catalog recovery against a loopback provider.
