# Using Lyrica

Sign in at the address your administrator gave you. If the server displays
**Set up Lyrica** or asks for the server passphrase, an administrator needs
to [finish setup or unlock the server](getting-started.md#first-run).

## Start a conversation

1. Select **New thread** in the sidebar. On a phone, open **Show threads**
   in the upper left first.
2. Choose **General** or **Private**. A private thread uses local models and
   keeps new memories in your private database. A general thread can use
   cloud models. See [privacy](../../README.md#privacy).
3. Enter a message and select **Send**. Use **+** to attach a file or the
   microphone to dictate. During a reply, an empty message box shows
   **Stop** in place of **Send**.

If there is no conversation model, open **Models → Tasks** and check the
list for the type of thread you chose. An administrator can
[connect a model](getting-started.md#add-models). Private threads need
a local model.

## Projects and threads

Use a project for work that needs several conversations. For example, a
field guide might have a project chat for decisions and separate threads
for the map and the cover. Each thread has its own message history.
The project supplies common instructions and memory.

1. Choose **New project** and select **General** or **Private**.
2. Describe the work in the project chat. To start a separate conversation
   from a message, open its **⋯** menu and choose **Start a thread**.
   If the agent suggests several threads, choose **Start** on one suggestion
   or **Start all**.
3. Select **Threads** in the project header to check progress. In the
   sidebar, use the arrow beside a project to expand its threads. Several
   projects can stay open at once.
4. Select a thread to read or reply. On a wide screen the thread can open
   beside the project. On a smaller screen it fills the window. Use the
   project link in the thread to return.

Pin a project or thread from its menu to keep it near the top of the
sidebar. On a phone, press and hold the row to open the menu. **Search**
finds conversations by title and content.

## Change models for a thread

Open **Thread settings** in the conversation header. A **Preset** supplies
a list of models for each task. Selecting a specific model for a task
replaces that list for this thread.

| Setting | Effect |
| --- | --- |
| **Conversation** | Chooses the model that replies. |
| **Thinking** | Sets the reasoning level on models that support it. |
| **Fallback** | Allows the next model in a list to answer if the first is unavailable. |
| **Helpers** | Selects models for subagents, titles and project monitoring. |
| **Images and speech** | Selects image, video, dictation and read-aloud models. |

To remove all model overrides, choose **Restore defaults → Restore preset**
at the top of the drawer. The thread keeps its selected preset. The menu
appears when you have overrides to clear. **Fallback** and network settings
have separate entries so you can reset them individually.

To change the lists that other threads inherit, use **Models → Tasks**.

## Give a thread access to files or services

Open **Thread settings → Access**. Expand **Folders**, **Machines**,
**Repositories** or **MCP servers** and select the resources the thread
needs. Closing a group leaves its selections in place.

**Privacy and network** controls connections. For example, a thread
working on a local folder can use that folder with internet access
turned off. Check the destination and permissions before sharing data with
a remote machine or service.

If the resource is missing, see [folder permissions](thread-access.md#folders),
[Git accounts](git-repositories.md#git-accounts) or
[SSH connections](remote-machines.md#connect-another-computer-over-ssh).

## Memory

Open **Memory** in the sidebar. **General** and **Private** show pages
outside projects. Choose **Projects** to browse project summaries. A lock
marks a private project. If you hide a pool in the sidebar, its projects
also disappear from the list.

Select a project to read its summary and the lines under **Always read**.
Every conversation in the project receives those lines. **Other pages**
lists the remaining pages with a short description of each. On a phone,
tap the project name above a page to return to the summary. To remove
a secondary page, open it and choose **Edit → Delete…**.

Use **Search projects** to find a project by name, page or saved fact.
To search messages as well, open a project and select the magnifying
glass in the header.

Each saved fact occupies one line. When a source is available, select
it to open the conversation that supplied the fact.

To correct a fact, open the line's **⋯** menu, select **Edit**, change
the text and select **Save**. The line is marked **yours**. On project
pages, open **⋯** to see **Written by you**. The agent and its overnight
maintenance leave your wording alone. Use **History** to
review earlier versions when available.

Lyrica looks for relevant page sections on the first message in a thread
and on the first message after a long conversation has been summarized.
You can also ask the agent to look up a past conversation. A project has
its own pages. **Outside memory** lets it consult additional memory
available to that thread.

Open **Sleep** to review overnight changes and questions. The journal
is for you to read. Conversations cannot search it.
