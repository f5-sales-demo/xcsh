# Inputs are the pinned catalog, installed registry, and actual CLI listing.
def inventory:
  map({id, versions: [.entries[].version] | sort}) | sort_by(.id);

($catalog[0] | .name as $marketplace
 | [.plugins[] | {id: (.name + "@" + $marketplace), versions: [.version]}]
 | sort_by(.id)) as $expected
| ($expected | length > 0)
  and (($expected | unique_by(.id) | length) == ($expected | length))
  and ($registry[0].version == 2)
  and (($registry[0].plugins | to_entries | map({id: .key, entries: .value}) | inventory) == $expected)
  and ((.marketplace | inventory) == $expected)
