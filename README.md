# Play Finance hourly sync

This workflow calls the public monitoring site's existing batch sync, then reads back the saved run. It runs at minute 35 each hour on a standard GitHub-hosted Linux runner, with no model, credentials, or dependency installs. GitHub may delay scheduled starts. The application source and data stay on Sites.
