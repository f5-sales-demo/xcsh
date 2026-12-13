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
{{/each}}

Citations:
{{#each citations}}
{{title}}: {{citedText}}
{{url}}
{{/each}}
