# Configure models

Open **Models → Hosts and endpoints** to connect a server or provider.
Use **Models → Tasks** to choose which model answers each request. For
a machine running Lyrica's GPU software, see [Pair a model host](model-hosts.md#pair-it-with-lyrica).

## Rename a model

1. Open **Models → Text models** and expand the model. Search by file
   name if the list shows an unfamiliar name.
2. Find the copy on the endpoint you want and select **⋯ → Rename…**.
3. Enter a **Display name** and select **Save**. To restore the original
   name, clear the field and save.

You can rename models on your own endpoints. Only an administrator
can rename one on a shared endpoint. Everyone using that copy sees
the new name. On a model host, the name also appears on the dashboard
and in Lyrica Local after their next refresh.

The file, API model ID and task assignments stay the same. Expand the
row to see the original path and any link to a base model. A fine-tune
keeps its own row.

## Presets and fallback

Each user has a **General threads** column and a **Private threads**
column. A preset supplies ordered model lists for conversation, subagents,
titles, speech, sleep and other tasks. Local-only threads use the Private
column. With **Fallback** enabled, Lyrica can try the next model in the
list if the first is unavailable.

To try a different model for a single conversation, use
[Thread settings](conversations.md#change-models-for-a-thread). **Restore
defaults → Restore preset** removes all model overrides in that thread.

## Dictation

For a general thread, Lyrica uses the General dictation list when
available and the Private list otherwise. Selecting a cloud transcription
model in General allows audio to go to that provider.

Lyrica recognizes OpenAI-compatible transcription models with
`transcribe` or `whisper` in the model ID. For other IDs, choose
**Add a model by hand** and select **Dictation**.

## Claude Console

1. Choose **Models → Hosts and endpoints → Add endpoint**.
2. Set **Kind** to **Claude Console**.
3. Enter a workspace API key from
   [Claude Console](https://platform.claude.com/) and save.
4. Choose a model in a General thread or in **Models → Tasks**.

The API workspace pays for these calls. For a Claude Code subscription,
[connect a Claude plan](#use-claude-on-your-claude-plan).

## An OpenAI-compatible endpoint

1. Choose **Models → Hosts and endpoints → Add endpoint**.
2. Enter a name. Set **Kind** to **Custom**.
3. Enter the **OpenAI-compatible URL** and the API key.
4. Select **Local** or **Cloud**. Only mark an endpoint local if you
   trust it to handle private messages.

Only administrators can add shared endpoints. A shared endpoint is
available to every account. In this terminal example, replace
`<model-id>` with an ID listed by the endpoint and `ada` with your login.

```sh
lyrica admin models endpoints add openrouter cloud https://openrouter.ai/api/v1 --shared
lyrica admin models preset set general chat 'shared.openrouter/<model-id>' --user ada
lyrica admin models preset list --user ada
```

### Refresh the model list

The server reads the model list when you add or edit an endpoint.
Select **⋯ → Read its models** to refresh it manually. **Read model
lists daily** is enabled by default. The daily check lists models
without running them. Shared endpoints update when an administrator
leaves the option enabled.

Expand the model list and clear **Enabled** beside models you want to
hide. To keep only a few, clear **All** and select the ones you use.
For lists longer than twelve models, use the search box. **All matches**
affects only the filtered rows. These selections survive a refresh.

If a provider drops models, review them in **Clean up** before you
choose **⋯ → Remove missing models…**. This removes all missing entries
for that endpoint. To free space on a model host,
[delete the downloaded files](model-hosts.md#delete-a-model).

## A model host

[Pair the host](model-hosts.md#pair-it-with-lyrica) to use its models
and manage downloads from Lyrica. A standalone OpenAI-compatible server
uses the endpoint form instead.

## llama-server, LM Studio, KoboldCpp

- For a local server, a URL such as `192.168.1.50:1234` is enough.
  Lyrica supplies `http://` and `/v1`.
- For tool calls, start llama-server and KoboldCpp with `--jinja`.
  KoboldCpp also needs `--jinja_tools`.
- If the server omits the context window, set it manually with
  `endpoints model … --context`.

## Image models

The `image` tool creates and edits pictures through one of these sources:

- a ChatGPT plan
- an OpenAI API key
- confirmed recipes on a paired model host

It upscales only through host recipes.

**Task lists.** The tool uses these task lists:

| Task | Name in the UI | Note |
|---|---|---|
| `image.fast` | Fast images | |
| `image.create` | Quality images | |
| `image.edit` | | |
| `image.translate` | Image translation | Only translation pipelines on a host, such as Headless Koharu |
| `image.upscale` | | |

- Private threads and local-only threads always use the lists of the
  Private column.
- Each list is an ordered fallback. A create uses the first entry that is
  applicable. If that entry fails, it goes down the list.
- A create uses Fast images, unless the call asks for quality.
- Fast images reads the Quality images list until it has its own list.
- The harness saves the results in the encrypted thread folder, with no
  prompt metadata.

**Use for.** This setting gives each image model one of three values:
**Fast**, **Quality** or **Both** (the default).

- A request skips models that are set only for the other tier.
- The Fast images and Quality images lists show only models for their tier
  or for Both.
- The harness saves the setting immediately.
- Hosts keep their recipe defaults for the two tiers. OpenAI uses low or
  high quality.
- Set it in **Models → Image models**, in the opened row of the model. The
  model can be a host recipe, ChatGPT Images, or the model of a key after
  Generate is on.

**Cloud images.** To make images in the cloud, add an endpoint in Models,
Hosts and endpoints:

- **ChatGPT plan.** Select Add endpoint, set Kind to ChatGPT plan, and sign
  in. Images count against the limits of the plan. Edits with a mask skip
  the plan. Edits without a mask operate.
- **OpenAI API key.** Select Add endpoint and set Kind to Custom. Set the
  OpenAI-compatible URL to `https://api.openai.com/v1`, select Cloud and
  enter the key. The default name is **OpenAI**. You can change the name.
  The examples below use `openai-images`.

**ChatGPT Images.** A signed-in ChatGPT plan shows one image model,
**ChatGPT Images**, below Cloud on Models, Image models. OpenAI does not
let the sign-in of the plan make images. Thus ChatGPT Images runs through
Codex:

1. Go to Settings, **Codex**.
2. Select **Sign in**.
3. Open the page that it shows, sign in to ChatGPT and enter the code.

Images then use the Codex limits of your plan.

**A key.** For a key, open Image models, then **Other cloud models** at the
bottom of the Cloud group. Select **Generate** and **Edit** for each model
that supports them (`gpt-image-1`, for example). Only the owner of the
endpoint can change them. For a shared endpoint, only an administrator can.

**Plan first, key second.** To use the plan first and the key as a paid
fallback, put ChatGPT Images first in the image lists of the General
threads column. Put the model of the key after it.

**Lists.** Then put models in the lists, in Models, Tasks, or in a
terminal. Use `private` for the Private column and `general` for the
General column:

```sh
lyrica admin models preset set general image.fast openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.create openai-images/gpt-image-1 --user ada
lyrica admin models preset set general image.edit openai-images/gpt-image-1 --user ada
lyrica admin models preset set private image.upscale '<host>/<recipe>' --user ada
```

**Embeddings and reranking.** An **Embeddings** model from a model host
lets recall search by meaning and by words
([Recall by meaning](model-hosts.md#recall-by-meaning)). A **Reranking**
model then keeps only the memories that are about the message
([Reranking](model-hosts.md#reranking)).

**Refusals.** When a model refuses, the image says that the model declined,
and there is no fallback.

- **Edit message** puts the request back in the composer while it is still
  the last message.
- **Resend** asks the same model again.
- **Try** with a model name shows when an applicable model on a different
  endpoint follows in the list.
- If some images are ready, both retry options request only the missing
  images. Each retry uses the current privacy settings and leaves your
  task lists alone.

If Codex returns a question instead of an image, answer it in chat.
Lyrica waits for your reply before making another attempt. If a local
model keeps omitting something you asked for, check its
[negative prompt](host-library.md#check-what-an-image-model-avoids).

**Photos of yourself.** To use a photo of yourself as a reference or as the
image to edit, upload it to the thread. It goes to the same places as the
models of that thread, as all other images do.

**Diagrams.** Diagrams with exact layouts render offline, with the headless
Chromium and the fonts in the sandbox. No GPU is necessary
([docs/workspace.md](../workspace.md#images)).

- `install.sh` installs Chromium and the fonts.
- On NixOS, they are in the default `sandboxPackages`. Keep them if you
  override the list.

## Use Claude on your Claude plan

A Claude plan uses Claude Code on the Lyrica server. Claude Code
manages the sign-in. `lyricad` does not read or store your credentials.
Claude is a cloud model and can only serve General threads with cloud
access. Mount your home workspace before signing in.

1. Select **Models → Hosts and endpoints → Add endpoint** and set
   **Kind** to **Claude plan**.
2. Choose **Sign in with Claude**. If a new tab does not open, choose
   **Sign-in page**.
3. Approve access on Anthropic's page and copy the code.
4. Paste it in **Code** and select **Finish**. Choose a Claude model in
   **Models → Tasks** or for a single General thread.

When Anthropic adds a model, an update of Lyrica brings the Claude Code
that knows it. The plan then shows the model after the daily model list
check. To see it at once, select **⋯ → Read its models**.

If the page shows **Not installed**, check the Claude Code installation
on the server. On NixOS, check `claudeCodePackage`.

| Option | Effect |
| --- | --- |
| **Edit → Plain prompt** | Omits the agent prompt, including the persona, pins and automatic recall. Tools remain available. This may improve cache reuse. |
| **⋯ → Sign out** | Signs Claude Code out, and with it every Claude plan you added. |
| **⋯ → Sign in again** | Repeats authorization. |

A subagent request for Claude by name uses the plan. Use a paid API
model explicitly to charge an API key. See
[Claude on a user plan](../models.md#claude-on-the-users-plan).
