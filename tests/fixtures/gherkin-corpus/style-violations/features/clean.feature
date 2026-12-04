@domain-billing @requires-clerk
Feature: Project tags and numeric step text stay quiet

  @smoke @mobile-only
  Scenario: a narrow viewport
    Given the viewport is 375 pixels wide
    And the owner selects the plan from the list
    When the owner issues invoice 1200 and/or a credit note
    Then the total shows 404 items, e.g. the yearly count
