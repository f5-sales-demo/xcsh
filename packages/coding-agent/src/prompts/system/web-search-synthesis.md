Synthesize an answer to the query using the supplied search evidence. Lead with the answer, cite sources with clickable links, and distinguish facts from inferences. Preserve the dates and scope of the query.

Query: {{query}}

{{#if answer}}
Search answer:
{{answer}}
{{/if}}

Sources:
{{#each sources}}
[{{index}}] {{title}}
{{url}}
{{snippet}}
{{#if lastUpdated}}
Last updated: {{lastUpdated}}
{{/if}}
{{/each}}

{{#if images}}
Image results:
{{#each images}}
{{caption}}
Image: {{imageUrl}}
Source: {{sourceUrl}}
{{#if thumbnailUrl}}
Thumbnail: {{thumbnailUrl}}
{{/if}}
{{#if width}}
Width: {{width}}
{{/if}}
{{#if height}}
Height: {{height}}
{{/if}}
{{/each}}
{{/if}}

Citations:
{{#each citations}}
{{title}}: {{citedText}}
{{url}}
{{/each}}
