# S1's morning again with one change: an untagged ramp at a ramp's speed in the network (network.mjs, 56 km/h; a trunk
# road's 48) in place of its expressway's 88. Routed on empty roads a quarter of the cars round PR-22 and PR-18 left
# the expressway by a ramp and came straight back on (cut-out X4: expressways 0.33 -> 0.35 of their counts, cars
# still running at 8:30 16,977 -> 14,773). Scored with main's validate.py (PR 56) on the counts fetched again.
MODE=morning SCALE=0.7 LIMIT=335 RUNARGS="--reroute=1 --reroute-period=300" DEMANDARGS="--spread=15 --vtype=lcMaxSpeedLatStanding=0.3;lcMaxSpeedLatFactor=0.5" . simlab/final.sh
