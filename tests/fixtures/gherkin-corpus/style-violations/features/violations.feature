@domain-billing
Feature: One scenario per advisory class

  @domain-auth
  Scenario: two domain tags
    Given an account owner

  Scenario: two actions
    When the owner issues an invoice
    When the owner voids it

  Scenario Outline: an oversized matrix
    Given a <tier> plan

    Examples:
      | tier |
      | t1   |
      | t2   |
      | t3   |
      | t4   |
      | t5   |
      | t6   |
      | t7   |
      | t8   |
      | t9   |
      | t10  |
      | t11  |
      | t12  |
      | t13  |

  Scenario: implementation leaks into step text
    Given the element [data-testid=submit] is visible
    And the owner clicks .submit-button
    And SELECT id FROM invoices returns a row
    And the owner opens /api/v1/invoices
    Then the export responds with status 404
    And the service returns 201

  @skip
  Scenario: an exempt scenario keeps its leaks
    When the owner opens /admin
    When the owner sees HTTP 500
