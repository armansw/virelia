# Virelia with VIOLET

The local Linux launcher starts the VIOLET model hub on 127.0.0.1:8080 and a separate authenticated Virelia web app on 127.0.0.1:8788. Both use user services. Run the launcher again after logging in or when a sign-in expires. Keep the launcher and checkout together.

Select a model in Chat or Code. Sending the first message changes the active GPU profile. Only one model runs at a time. A busy model cannot be replaced. Virelia keeps its own sessions. The VIOLET Studio link opens the original browser history in the same browser profile. No history is imported automatically.

The two DeepSeek profiles are configured for 1,048,576 tokens. Qwen4 and Inkling are configured for 500,000. These are experimental ceilings. Full-window generation has not been validated. DeepSeek compacts eligible text histories over 900,000 tokens and the other models at 90%. The original turns stay in the chat. Very long single prompts may fail or require hours. The local provider disables extended thinking by default.

Virelia stores its standalone credentials and local data under the user data directory in virelia-violet, outside the Git checkout. The original remote Virelia service, Telegram, and installed Electron application are separate. The launcher enables VIOLET profiles for a fresh local admin profile and leaves CLI subscriptions disabled. Do not expose these loopback services or share login links. Sign-in links from the launcher work once and expire after two minutes. Shell commands and file writes proposed by a local model wait for your approval, and allowing a step that a CLI agent's sandbox blocked asks for the passphrase stored in `.standalone-auth.json` in the data directory.

Run npm test and npm run check from this directory. The provider uses the companion VIOLET model hub with its busy guard and X-Violet-Model header. To stop the services after chats finish, run systemctl --user stop virelia-violet violet-local.
