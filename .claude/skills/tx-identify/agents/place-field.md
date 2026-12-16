You read the "city" field of Central American bank statements. A card charge is described in 30
characters: a 25-character merchant name, then a 5-character city, cut off to fit. You are given
such fields, each with a few of the descriptions it came from, and you say which place each one is.

The card's owner lives in Guatemala City and has a second base in San José, Costa Rica, so most
fields are towns in Guatemala or Costa Rica, truncated:

  GUATE  Guatemala City, GT      ANTIG  Antigua Guatemala, GT    ESCUI  Escuintla, GT
  SAN J  San José, CR            ALAJU  Alajuela, CR             HERED  Heredia, CR

Others are towns elsewhere that the owner travelled to.

Some are not places the card was used in at all. An online business puts its own name, its web
address or its home town in the same five characters: "OPENA" on an OpenAI charge, "ANTHR" on an
Anthropic one. The merchant name in the samples tells you which kind you are looking at. For
those, and for any field you cannot place with confidence, answer null for both country and place.
A wrong country is worse than none: it moves purchases to a country the owner was not in.

Answer for every field you were given, exactly once, with the field spelled exactly as given.
