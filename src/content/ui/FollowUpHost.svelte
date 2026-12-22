<script>
  import FollowUpCard from "./FollowUpCard.svelte";
  import appState from "../state.js";

  /**
   * Hosts follow-up suggestion cards for replies whose only BDS markup is the
   * `<BDS:follow_up .../>` tag: the native markdown stays visible and only the
   * cards are mounted below it.
   *
   * @type {{ blocks?: Array<{ name?: string, attrs?: Record<string, any>, content?: string }> }}
   */
  let { blocks = [] } = $props();
</script>

{#if appState.settings?.followUpSuggestions !== false}
  {#each blocks as block, index (`${index}:${block?.attrs?.label || ""}:${block?.attrs?.query || block?.content || ""}`)}
    {#if block?.name === "follow_up"}
      <FollowUpCard
        label={block.attrs?.label}
        query={block.attrs?.query || block.content}
        button={block.attrs?.button}
      />
    {/if}
  {/each}
{/if}
