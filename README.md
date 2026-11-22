# skygame16-marketplace

Marketplace personnelle de plugins pour Claude (Claude Desktop / Claude Code).

## Ajouter la marketplace

Dans Claude Desktop : **Paramètres → Plugins → Ajouter une marketplace**, puis colle :

```
https://github.com/skygame16/claude-marketplace
```

Ou dans Claude Code :

```
/plugin marketplace add skygame16/claude-marketplace
```

## Ajouter un plugin

1. Crée un dossier `plugins/<nom>/` avec `.claude-plugin/plugin.json` et tes `skills/`, `commands/`, `agents/`…
2. Ajoute une entrée dans `.claude-plugin/marketplace.json` (`"source": "./plugins/<nom>"`).
3. Commit et push.
